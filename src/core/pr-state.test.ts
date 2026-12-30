/** The PR's state after the bots (R-10 step 5), decided from facts alone. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AutoMergeVerdict } from "./automerge.ts";
import { autoMergeCommitBody, decidePrState, ownAutoMergeHead, type PrStateFacts } from "./pr-state.ts";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const LABEL = "review/human";

const facts = (o: Partial<PrStateFacts> = {}): PrStateFacts => ({
  open: true,
  draft: false,
  headSha: HEAD,
  labels: [],
  humanLabel: LABEL,
  ci: { state: "passed", detail: "build" },
  check: "completed",
  openImportant: 0,
  actProblems: [],
  branchWaitsFor: [],
  autoMergeAllowed: true,
  approvals: [],
  ...o,
});
const verdict = (mode: "act" | "shadow", eligible = true): AutoMergeVerdict => ({
  headSha: HEAD,
  eligible,
  ...(eligible ? { rule: { id: "r", level: "repository", source: ".review/automerge.yaml", mode } } : {}),
  blockers: [],
  rules: [],
  guards: { checked: 0, matched: [] },
  errors: [],
});
const short = (f: PrStateFacts) => {
  const d = decidePrState(f);
  return [d.state, d.label, d.merge];
};

test("people get a PR once CI passed, the bots are done and no Important thread is open; the label goes when that stops", () => {
  assert.deepEqual(short(facts()), ["human", "add", "keep"]);
  assert.deepEqual(short(facts({ labels: ["Review/Human"] })), ["human", "keep", "keep"], "labels match as GitHub's do");
  const not: Array<Partial<PrStateFacts>> = [
    { draft: true },
    { ci: { state: "pending", detail: "build" } },
    { ci: { state: "failed", detail: "build" } },
    { ci: { state: "none", detail: "" } },
    { check: "missing" },
    { check: "running" },
    { openImportant: 1 },
  ];
  for (const o of not) {
    assert.deepEqual(short(facts(o)), ["not-ready", "keep", "keep"], JSON.stringify(o));
    assert.deepEqual(short(facts({ ...o, labels: [LABEL] })), ["not-ready", "remove", "keep"], JSON.stringify(o));
  }
  assert.deepEqual(short(facts({ open: false, labels: [LABEL] })), ["closed", "keep", "keep"]);
});

test("a missing review is not waited for when a withoutReview rule covers the PR; everything else still is (Q-107)", () => {
  const covered = { check: "missing" as const, noReviewRule: "r" };
  assert.deepEqual(short(facts(covered)), ["human", "add", "keep"]);
  assert.deepEqual(decidePrState(facts({ ...covered, verdict: verdict("act"), actProblems: ["it conflicts with the base branch"] })).reasons, ["CI passed and rule r needs no review", "rule r lets it merge, but it conflicts with the base branch"]);
  assert.deepEqual(short(facts({ ...covered, verdict: verdict("act") })), ["auto-merge", "keep", "merge"]);
  const not: Array<Partial<PrStateFacts>> = [{ draft: true }, { ci: { state: "pending", detail: "x" } }, { ci: { state: "failed", detail: "x" } }, { ci: { state: "none", detail: "" } }, { ci: { state: "absent", detail: "" } }, { check: "running" }, { openImportant: 1 }];
  for (const o of not) assert.deepEqual(short(facts({ ...covered, ...o, labels: [LABEL] })), ["not-ready", "remove", "keep"], JSON.stringify(o));
});

test("only an act rule merges; a shadow rule changes nothing", () => {
  assert.deepEqual(short(facts({ verdict: verdict("shadow") })), ["human", "add", "keep"]);
  assert.deepEqual(short(facts({ verdict: verdict("act", false) })), ["human", "add", "keep"]);
  assert.deepEqual(short(facts({ verdict: verdict("act") })), ["auto-merge", "keep", "merge"]);
  assert.deepEqual(short(facts({ verdict: verdict("act"), labels: [LABEL] })), ["auto-merge", "remove", "merge"], "never both");
  assert.deepEqual(short(facts({ verdict: verdict("act"), check: "missing" })), ["auto-merge", "keep", "merge"], "a rule without a review needs no check");
  assert.deepEqual(short(facts({ verdict: verdict("act"), check: "running" })), ["not-ready", "keep", "keep"], "but one that runs is waited for");
  assert.deepEqual(short(facts({ verdict: verdict("act"), draft: true })), ["not-ready", "keep", "keep"]);
});

test("GitHub auto-merge while the branch waits for checks, else the job merges; without the setting it waits", () => {
  const f = { verdict: verdict("act"), branchWaitsFor: ["e2e"] };
  assert.deepEqual(short(facts(f)), ["auto-merge", "keep", "enable"]);
  assert.deepEqual(short(facts({ ...f, autoMergeAllowed: false, labels: [LABEL] })), ["not-ready", "remove", "keep"]);
  assert.match(decidePrState(facts({ ...f, autoMergeAllowed: false })).reasons.join(), /once the branch's required checks pass: e2e/);
  assert.deepEqual(short(facts({ verdict: verdict("act"), autoMergeAllowed: false })), ["auto-merge", "keep", "merge"]);
});

test("what stops a merge sends the PR to people with the reason", () => {
  const d = decidePrState(facts({ verdict: verdict("act"), actProblems: ["the branch needs an approving review"] }));
  assert.equal(d.state, "human");
  assert.equal(d.label, "add");
  assert.match(d.reasons.join("; "), /rule r lets it merge, but the branch needs an approving review/);
});

test("the job's own auto-merge follows the head; a person's is never touched", () => {
  const ours = { ours: true, headSha: HEAD };
  assert.deepEqual(short(facts({ verdict: verdict("act"), autoMerge: ours })), ["auto-merge", "keep", "keep"]);
  assert.deepEqual(short(facts({ verdict: verdict("act"), autoMerge: { ours: true, headSha: OLD } })), ["auto-merge", "keep", "renew"]);
  assert.deepEqual(short(facts({ ci: { state: "pending", detail: "build" }, autoMerge: { ours: true, headSha: OLD } })), ["not-ready", "keep", "disable"], "a push withdraws it");
  assert.deepEqual(short(facts({ verdict: verdict("shadow"), autoMerge: ours })), ["human", "add", "disable"], "so does a rule back in shadow");
  for (const f of [facts({ ci: { state: "pending", detail: "x" } }), facts(), facts({ verdict: verdict("act") })]) assert.equal(decidePrState({ ...f, autoMerge: { ours: false } }).merge, "keep");
  assert.deepEqual(short(facts({ autoMerge: { ours: false } })), ["human", "add", "keep"], "it may wait for a person's approval");
});

test("the merge text names the rule and the head, and only a bot's request with it last is the job's", () => {
  const body = autoMergeCommitBody("Bump\nReview-bot-auto-merge: rule=x head=1", "dependabot-go", HEAD);
  assert.equal(body, `Bump Review-bot-auto-merge: rule=x head=1\n\nReview-bot-auto-merge: rule=dependabot-go head=${HEAD}`);
  assert.equal(ownAutoMergeHead({ byBot: true, text: body }), HEAD);
  assert.equal(ownAutoMergeHead({ byBot: true, text: `${body}\r\n` }), HEAD);
  assert.equal(ownAutoMergeHead({ byBot: false, text: body }), undefined);
  assert.equal(ownAutoMergeHead({ byBot: true, text: `${body}\nmore` }), undefined);
  assert.equal(ownAutoMergeHead({ byBot: true, text: null }), undefined);
});

test("it approves the head a rule merges, once, and withdraws its approval as soon as no rule does (Q-105)", () => {
  const act = { verdict: verdict("act") };
  assert.equal(decidePrState(facts(act)).approval, "give");
  assert.equal(decidePrState(facts({ ...act, approvals: [HEAD] })).approval, "keep");
  assert.equal(decidePrState(facts({ ...act, approvals: [OLD] })).approval, "give", "an approval of another head does not count");
  assert.equal(decidePrState(facts()).approval, "keep", "none to withdraw");
  for (const o of [{}, { ci: { state: "failed" as const, detail: "e2e" } }, { ...act, actProblems: ["x"] }, { verdict: verdict("shadow") }]) {
    assert.equal(decidePrState(facts({ ...o, approvals: [OLD] })).approval, "withdraw");
  }
  assert.equal(decidePrState(facts({ open: false, approvals: [HEAD] })).approval, "keep");
});

test("a PR no CI ran for: to people once the bots are done, not before", () => {
  const absent = { ci: { state: "absent" as const, detail: "" } };
  assert.deepEqual(short(facts(absent)), ["human", "add", "keep"]);
  assert.deepEqual(short(facts({ ...absent, check: "missing" })), ["not-ready", "keep", "keep"]);
});
