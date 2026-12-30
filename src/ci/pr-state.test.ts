/** The PR state job end to end against a scripted GitHub (R-10 step 5). No network. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { runCi } from "../cli/ci.ts";
import { parseAgentSettings } from "../pipeline/agent-settings.ts";
import { Github } from "./github.ts";
import { type PrStateInputs, type PrStateResult, prStateTarget, runPrState } from "./pr-state.ts";
import { type FakeRepo, fakeGithub, SHA_A, SHA_B, SHA_C } from "./testing.ts";

const HEAD = SHA_A;
const BASE = SHA_B;
const NEXT = SHA_C;
const LABEL = "review/human";
const BOT = "dependabot[bot]";

const rule = (o: { mode?: string; extra?: string } = {}) => `rules:
  - id: dependabot-go
    mode: ${o.mode ?? "act"}
    withoutReview: true
    paths: ["go.mod", "go.sum"]
    authors: ["${BOT}"]
    outsideContributors: true
${o.extra ?? ""}`;
const CONFIG = `state:\n  require: [build, e2e]\n`;

const bumpCommit = (sha: string) => ({ sha, author: BOT, committer: "web-flow", verified: true });
const bumpFiles = () => [
  { filename: "go.mod", status: "modified", additions: 1, deletions: 1 },
  { filename: "go.sum", status: "modified", additions: 2, deletions: 2 },
];
const green = (sha: string) => [
  { id: 1, name: "build", head_sha: sha, status: "completed", conclusion: "success" as string | null },
  { id: 2, name: "e2e", head_sha: sha, status: "completed", conclusion: "success" as string | null },
];
const review = (sha: string, conclusion: string | null = "success", summary = "Reviewed.") => ({
  id: 10,
  name: "ai-review/main",
  head_sha: sha,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  output: { title: "Reviewed", summary },
});

/** A Dependabot PR changing only go.mod and go.sum, CI green, an act rule, no branch protection: cass-operator's case. */
function dependabot(o: { rule?: string | undefined } = {}): FakeRepo {
  return {
    pulls: { 7: { number: 7, user: { login: BOT, type: "Bot" }, association: "NONE", labels: ["dependencies"], head: HEAD, base: BASE, title: "Bump k8s.io/api" } },
    roles: {},
    files: {
      [`.review/review-bot.yaml@${BASE}`]: CONFIG,
      [`.review/automerge.yaml@${BASE}`]: o.rule ?? rule(),
    },
    checks: green(HEAD),
    comparisons: { [HEAD]: { commits: [bumpCommit(HEAD)], files: bumpFiles() } },
  };
}

/** A person's PR, reviewed, CI green, no rules. */
function ordinary(): FakeRepo {
  return {
    pulls: { 7: { number: 7, user: { login: "alice" }, labels: [], head: HEAD, base: BASE } },
    roles: {},
    files: { [`.review/review-bot.yaml@${BASE}`]: CONFIG },
    checks: [...green(HEAD), review(HEAD)],
  };
}

async function run(repo: FakeRepo, inputs: Partial<PrStateInputs> = {}, target = prStateTarget("workflow_dispatch", {}, 7)) {
  const { fetch, calls } = fakeGithub(repo);
  const log: string[] = [];
  const gh = new Github({ token: "t", repo: "o/r", fetch });
  const results = await runPrState(gh, target, { name: "main", ...inputs }, (l) => log.push(l), { sleep: async () => {} });
  const writes = calls.filter((c) => c.method !== "GET" && !(c.path.endsWith("/graphql") && !String((c.body as { query: string }).query).startsWith("mutation")));
  return { results, r: results[0]!, calls, writes, log };
}
const stateOf = (r: PrStateResult) => r.error ?? r.decision!.state;
const enabling = (writes: Array<{ body?: unknown }>) => writes.filter((c) => JSON.stringify(c.body ?? "").includes("enablePullRequestAutoMerge"));

describe("a Dependabot bump of go.mod and go.sum", () => {
  test("merges at once when nothing more holds it: GitHub refuses auto-merge there, so the job merges the head it checked", async () => {
    const repo = dependabot();
    const { r, writes } = await run(repo);
    assert.equal(stateOf(r), "auto-merge");
    assert.equal(repo.pulls[7]!.state, "merged");
    assert.deepEqual(writes.map((c) => [c.method, c.path]), [["POST", "/graphql"], ["PUT", "/pulls/7/merge"]], "the approval and the merge, no label");
    assert.deepEqual(repo.pulls[7]!.reviews!.map((x) => [x.state, x.head]), [["APPROVED", HEAD]]);
    const body = writes[1]!.body as { sha: string; merge_method: string; commit_message: string };
    assert.equal(body.sha, HEAD);
    assert.equal(body.merge_method, "squash");
    assert.equal(body.commit_message, `Review-bot-auto-merge: rule=dependabot-go head=${HEAD}`);
  });

  test("turns GitHub auto-merge on while the branch waits for another required check, once, for exactly this head", async () => {
    const repo = dependabot();
    repo.protection = { main: ["build", "slow"] };
    const first = await run(repo);
    assert.equal(stateOf(first.r), "auto-merge");
    assert.equal(repo.pulls[7]!.state, undefined, "not merged");
    assert.equal(repo.pulls[7]!.autoMerge!.method, "SQUASH");
    assert.equal(enabling(first.writes).length, 1);
    assert.equal((enabling(first.writes)[0]!.body as { variables: { head: string } }).variables.head, HEAD);
    assert.deepEqual((await run(repo)).writes, [], "a repeated event changes nothing");
  });

  test("a push withdraws it: off until the new head's own CI passed; a foreign commit keeps it off", async () => {
    const repo = dependabot();
    repo.protection = { main: ["build", "slow"] };
    await run(repo);
    assert.ok(repo.pulls[7]!.autoMerge);
    repo.pulls[7]!.head = NEXT;
    repo.comparisons![NEXT] = { commits: [bumpCommit(HEAD), { sha: NEXT, author: "mallory", committer: "mallory", verified: true }], files: bumpFiles() };
    const pushed = await run(repo, {}, prStateTarget("pull_request_target", { pull_request: { number: 7 } }));
    assert.equal(stateOf(pushed.r), "not-ready");
    assert.equal(repo.pulls[7]!.autoMerge, undefined);
    // An old head's CI result arriving late finds no PR.
    assert.deepEqual((await run(repo, {}, prStateTarget("workflow_run", { workflow_run: { event: "pull_request", head_sha: HEAD } }))).results, []);
    repo.checks!.push(...green(NEXT), review(NEXT, "skipped"));
    const later = await run(repo);
    assert.equal(stateOf(later.r), "human");
    assert.match(later.r.verdict!, /is by mallory, not in the rule's authors/);
    assert.equal(repo.pulls[7]!.autoMerge, undefined);
    assert.deepEqual(repo.pulls[7]!.labels, ["dependencies", LABEL]);
  });

  test("Dependabot's own rebase: auto-merge is renewed for the new head once it passed", async () => {
    const repo = dependabot();
    repo.protection = { main: ["slow"] };
    await run(repo);
    repo.pulls[7]!.head = NEXT;
    repo.comparisons![NEXT] = { commits: [bumpCommit(NEXT)], files: bumpFiles() };
    repo.checks!.push(...green(NEXT));
    assert.match((await run(repo)).r.did.join(), /auto-merge off \(it was for an earlier head\),approved, rule dependabot-go,auto-merge on/);
    assert.ok(repo.pulls[7]!.autoMerge!.body!.endsWith(`head=${NEXT}`));
  });

  const not: Array<[string, (r: FakeRepo) => void, RegExp]> = [
    ["another changed file", (r) => r.comparisons![HEAD]!.files.push({ filename: "main.go", status: "modified" }), /main\.go outside its paths/],
    ["a file renamed to go.sum", (r) => (r.comparisons![HEAD]!.files[1] = { filename: "go.sum", previous_filename: "evil.go", status: "renamed" }), /evil\.go/],
    ["failing CI", (r) => (r.checks![1]!.conclusion = "failure"), /required CI is failed/],
    ["pending CI", (r) => Object.assign(r.checks![1]!, { status: "in_progress", conclusion: null }), /required CI is pending/],
    ["CI that has not reported", (r) => (r.checks = []), /required CI is pending/],
    ["one check that has not reported", (r) => r.checks!.pop(), /required CI is pending/],
    ["CI that was skipped", (r) => (r.checks![1]!.conclusion = "skipped"), /\(e2e\) was skipped/],
    ["no named check", (r) => (r.files![`.review/review-bot.yaml@${BASE}`] = "state:\n  require: required\n"), /required CI is (not named|pending)/],
    ["a failing check nobody named", (r) => r.checks!.push({ id: 3, name: "osv-scan", head_sha: HEAD, status: "completed", conclusion: "failure" }), /./],
    ["another author", (r) => (r.pulls[7]!.user = { login: "mallory" }), /author mallory not allowed/],
    ["a person called like the bot", (r) => (r.pulls[7]!.user = { login: "dependabot" }), /author dependabot not allowed/],
    ["a foreign commit", (r) => r.comparisons![HEAD]!.commits.unshift({ sha: NEXT, author: "mallory", committer: "mallory", verified: true }), /by mallory/],
    ["a commit that only claims the bot as its author", (r) => (r.comparisons![HEAD]!.commits[0] = { sha: HEAD, author: BOT, committer: "mallory", verified: true }), /committed by mallory/],
    ["an unsigned commit", (r) => (r.comparisons![HEAD]!.commits[0]!.verified = false), /no signature/],
    ["more commits than were read", (r) => (r.comparisons![HEAD]!.total = 300), /only 1 of 300/],
    ["a matching guard", (r) => (r.files![`.review/guards.yaml@${BASE}`] = `guards:\n  - id: hold\n    reason: freeze\n    paths: ["go.mod"]\n`), /guard hold/],
    ["an unreadable guard file", (r) => (r.files![`.review/guards.yaml@${BASE}`] = "guards: [}"), /guard unreadable-guard-file/],
    ["shadow mode", (r) => (r.files![`.review/automerge.yaml@${BASE}`] = rule({ mode: "shadow" })), /eligible under rule dependabot-go .*shadow/],
    ["an open thread", (r) => (r.pulls[7]!.threads = [{ author: "bob", body: "wait" }]), /1 open thread/],
    ["a review under way", (r) => r.checks!.push(review(HEAD, null)), /./],
    ["an invalid configuration", (r) => (r.files![`.review/review-bot.yaml@${BASE}`] = "nonsense: 1"), /./],
    ["requested changes", (r) => (r.pulls[7]!.reviews = [{ state: "CHANGES_REQUESTED", login: "bob" }]), /./],
    ["a conflict", (r) => (r.pulls[7]!.mergeable = "CONFLICTING"), /./],
    ["a draft", (r) => (r.pulls[7]!.draft = true), /./],
  ];
  test("to people, though no review reports, when the rule names the author but cannot merge the PR (Q-107)", async () => {
    const people: Array<[string, (r: FakeRepo) => void]> = [
      ["a conflict", (r) => (r.pulls[7]!.mergeable = "CONFLICTING")],
      ["another file", (r) => r.comparisons![HEAD]!.files.push({ filename: "main.go", status: "modified" })],
      ["a foreign commit", (r) => r.comparisons![HEAD]!.commits.unshift({ sha: NEXT, author: "mallory", committer: "mallory", verified: true })],
      ["a guard", (r) => (r.files![`.review/guards.yaml@${BASE}`] = `guards:\n  - id: hold\n    reason: freeze\n    paths: ["go.mod"]\n`)],
      ["shadow mode", (r) => (r.files![`.review/automerge.yaml@${BASE}`] = rule({ mode: "shadow" }))],
    ];
    for (const [what, change] of people) {
      const repo = dependabot();
      change(repo);
      const { r } = await run(repo);
      assert.equal(stateOf(r), "human", what);
      assert.ok(repo.pulls[7]!.labels.includes(LABEL), what);
    }
    const failing = dependabot();
    failing.checks![1]!.conclusion = "failure";
    assert.equal(stateOf((await run(failing)).r), "not-ready");
  });
  test("a rule without authors covers only the PRs it matches: others wait for their review", async () => {
    const docs = (file: string) => {
      const repo = dependabot({ rule: `rules:\n  - id: docs\n    withoutReview: true\n    paths: ["docs/**"]\n` });
      Object.assign(repo.pulls[7]!, { user: { login: "alice" }, association: "MEMBER" });
      repo.comparisons![HEAD]!.files = [{ filename: file, status: "modified" }];
      return repo;
    };
    assert.equal(stateOf((await run(docs("docs/a.md"))).r), "human");
    assert.equal(stateOf((await run(docs("main.go"))).r), "not-ready");
  });

  const yes: Array<[string, (r: FakeRepo) => void]> = [
    ["a file its paths allow is added, whatever is in it", (r) => (r.comparisons![HEAD]!.files[1] = { filename: "sub/go.mod", status: "added" })],
    [
      "a listed person's own commit on the bot's branch",
      (r) => {
        r.files![`.review/automerge.yaml@${BASE}`] = rule().replace(`["${BOT}"]`, `["${BOT}", "alice"]`);
        r.comparisons![HEAD]!.commits.unshift({ sha: NEXT, author: "alice", committer: "alice", verified: true });
      },
    ],
    [
      "a rule on paths alone, for a person's PR",
      (r) => {
        r.files![`.review/automerge.yaml@${BASE}`] = `rules:\n  - id: docs\n    mode: act\n    withoutReview: true\n    paths: ["docs/**"]\n`;
        Object.assign(r.pulls[7]!, { user: { login: "alice" }, association: "MEMBER" });
        r.comparisons![HEAD] = { commits: [{ sha: HEAD, author: "alice", committer: "alice" }], files: [{ filename: "docs/a.md", status: "modified" }] };
      },
    ],
  ];
  for (const [what, change] of yes) {
    test(`merges without a review: ${what}`, async () => {
      const repo = dependabot();
      change(repo);
      const { r } = await run(repo);
      assert.equal(r.error, undefined);
      assert.equal(r.decision!.state, "auto-merge", r.verdict);
      assert.equal(repo.pulls[7]!.state, "merged");
    });
  }

  for (const [what, change, why] of not) {
    test(`does not merge: ${what}`, async () => {
      for (const protection of [undefined, { main: ["slow"] }]) {
        const repo = dependabot();
        if (protection) repo.protection = protection;
        change(repo);
        const { r, writes } = await run(repo);
        assert.equal(r.error, undefined);
        assert.notEqual(r.decision!.state, "auto-merge");
        assert.notEqual(repo.pulls[7]!.state, "merged");
        assert.equal(repo.pulls[7]!.autoMerge, undefined);
        assert.ok(writes.every((w) => w.path.startsWith("/issues/7/labels")), "nothing but the label is touched");
        if (r.verdict !== undefined) assert.match(r.verdict, why);
      }
    });
  }

  const oldReview = (repo: FakeRepo) => repo.pulls[7]!.reviews!.map((r) => [r.state, r.head]);

  test("the approval carries a branch that requires one, names its commit, and is given once", async () => {
    const repo = dependabot();
    repo.approvals = { count: 1 };
    repo.protection = { main: ["slow"] };
    const { r, writes } = await run(repo);
    assert.equal(stateOf(r), "auto-merge");
    assert.deepEqual(oldReview(repo), [["APPROVED", HEAD]]);
    assert.match(repo.pulls[7]!.reviews![0]!.body!, /rule `dependabot-go`.*No person has looked at it[^]*Review-bot-auto-merge: rule=dependabot-go head=a{40}$/);
    assert.match(JSON.stringify(writes[0]!.body), /addPullRequestReview/, "approved before auto-merge goes on");
    assert.deepEqual((await run(repo)).writes, [], "a repeated event approves nothing twice");
    repo.checks!.push({ id: 4, name: "slow", head_sha: HEAD, status: "completed", conclusion: "success" });
    delete repo.pulls[7]!.autoMerge;
    await run(repo);
    assert.equal(repo.pulls[7]!.state, "merged");
  });

  test("the approval is withdrawn when the PR stops qualifying: a push, a failed check, a change request, a guard, shadow mode", async () => {
    const stops: Array<[string, (r: FakeRepo) => void]> = [
      ["push", (r) => (r.pulls[7]!.head = NEXT)],
      ["failed check", (r) => (r.checks![1]!.conclusion = "failure")],
      ["change request", (r) => r.pulls[7]!.reviews!.push({ state: "CHANGES_REQUESTED", login: "bob" })],
      ["guard", (r) => (r.files![`.review/guards.yaml@${BASE}`] = `guards:\n  - id: hold\n    reason: freeze\n    paths: ["go.mod"]\n`)],
      ["shadow", (r) => (r.files![`.review/automerge.yaml@${BASE}`] = rule({ mode: "shadow" }))],
      ["no rules", (r) => delete r.files![`.review/automerge.yaml@${BASE}`]],
    ];
    for (const [what, stop] of stops) {
      const repo = dependabot();
      repo.protection = { main: ["slow"] };
      await run(repo);
      repo.comparisons![NEXT] = { commits: [{ sha: NEXT, author: "mallory", committer: "mallory" }], files: bumpFiles() };
      stop(repo);
      const { r } = await run(repo);
      assert.equal(r.error, undefined, what);
      assert.deepEqual(oldReview(repo)[0], ["DISMISSED", HEAD], what);
      assert.equal(repo.pulls[7]!.autoMerge, undefined, what);
      assert.deepEqual((await run(repo)).writes, [], `${what}: once`);
    }
  });

  test("an approval that was withdrawn, by the job or a person, is not given again on that head, but is on the next", async () => {
    const repo = dependabot();
    repo.protection = { main: ["slow"] };
    repo.checks!.push(review(HEAD, "skipped"));
    await run(repo);
    repo.pulls[7]!.reviews![0]!.state = "DISMISSED";
    const { r } = await run(repo);
    assert.equal(stateOf(r), "human");
    assert.match(r.decision!.reasons.join("; "), /approval of this head was withdrawn/);
    assert.equal(repo.pulls[7]!.autoMerge, undefined);
    repo.pulls[7]!.head = NEXT;
    repo.comparisons![NEXT] = { commits: [bumpCommit(NEXT)], files: bumpFiles() };
    repo.checks!.push(...green(NEXT));
    assert.equal(stateOf((await run(repo)).r), "auto-merge");
    assert.deepEqual(oldReview(repo), [["DISMISSED", HEAD], ["APPROVED", NEXT]]);
  });

  test("a branch that wants a code owner or a second approval: withdrawn, to people, and no approving and dismissing with every event", async () => {
    for (const approvals of [{ count: 1, codeOwner: true }, { count: 2 }]) {
      const repo = dependabot();
      repo.approvals = approvals;
      repo.checks!.push(review(HEAD, "skipped"));
      const { r } = await run(repo);
      assert.equal(stateOf(r), "human");
      assert.match(r.decision!.reasons.join("; "), /needs more than the bot's approval/);
      assert.deepEqual(oldReview(repo), [["DISMISSED", HEAD]]);
      assert.deepEqual(repo.pulls[7]!.labels, ["dependencies", LABEL]);
      assert.deepEqual((await run(repo)).writes, []);
    }
  });

  test("without the repository's setting GitHub refuses the approval: nothing merges, people get it and the setting is named", async () => {
    const repo = dependabot();
    repo.settings = { approve: false };
    repo.checks!.push(review(HEAD, "skipped"));
    const { r } = await run(repo);
    assert.equal(stateOf(r), "human");
    assert.match(r.decision!.reasons.join("; "), /Allow GitHub Actions to create and approve pull requests/);
    assert.notEqual(repo.pulls[7]!.state, "merged");
  });

  test("a push while it approves: the approval is withdrawn and nothing merges", async () => {
    const repo = dependabot();
    repo.onApproved = () => (repo.pulls[7]!.head = NEXT);
    const { r } = await run(repo);
    assert.match(r.error!, /changed while it was approved/);
    assert.deepEqual(oldReview(repo), [["DISMISSED", HEAD]]);
    assert.notEqual(repo.pulls[7]!.state, "merged");
    const stuck = dependabot();
    stuck.onApproved = () => (stuck.pulls[7]!.head = NEXT);
    stuck.noDismissals = true;
    assert.match((await run(stuck)).r.error!, /changed while it was approved.*dismiss it by hand/);
  });

  test("an approval that cannot be withdrawn fails the run and says what to do; the label still follows", async () => {
    const repo = dependabot();
    repo.protection = { main: ["slow"] };
    repo.checks!.push(review(HEAD, "skipped"));
    await run(repo);
    repo.noDismissals = true;
    repo.files![`.review/automerge.yaml@${BASE}`] = rule({ mode: "shadow" });
    const { r } = await run(repo);
    assert.match(r.error!, /could not be withdrawn, dismiss it by hand/);
    assert.equal(repo.pulls[7]!.autoMerge, undefined);
    assert.ok(repo.pulls[7]!.labels.includes(LABEL));
  });

  test("a person's approval, even one that copies the job's text, is never dismissed", async () => {
    const repo = dependabot({ rule: rule({ mode: "shadow" }) });
    repo.pulls[7]!.reviews = [{ state: "APPROVED", login: "alice", body: `Review-bot-auto-merge: rule=x head=${HEAD}` }];
    await run(repo);
    assert.equal(repo.pulls[7]!.reviews[0]!.state, "APPROVED");
  });

  test("a merge GitHub refuses goes to people; a head that moved is an error and leaves the PR alone", async () => {
    const repo = dependabot();
    repo.checks!.push(review(HEAD, "skipped"));
    repo.mergeErrors = [1, 2, 3].map(() => ({ status: 405, message: "Repository rule violations found" }));
    const { r } = await run(repo);
    assert.equal(stateOf(r), "human");
    assert.match(r.decision!.reasons.join("; "), /GitHub refused the merge: .*rule violations/);
    assert.ok(repo.pulls[7]!.labels.includes(LABEL));

    const passing = dependabot();
    passing.mergeErrors = [{ status: 405, message: "Base branch was modified. Review and try the merge again." }];
    assert.equal(stateOf((await run(passing)).r), "auto-merge", "a refusal that passes is tried again");

    const moved = dependabot();
    moved.mergeErrors = [{ status: 409, message: "Head branch was modified" }];
    const m = await run(moved);
    assert.match(m.r.error!, /HTTP 409/);
    assert.deepEqual(moved.pulls[7]!.labels, ["dependencies"]);
  });

  test("a person's token is refused: that auto-merge could not be told from the person's own", async () => {
    const repo = dependabot();
    repo.protection = { main: ["slow"] };
    repo.checks!.push(review(HEAD, "skipped"));
    repo.actor = { login: "alice", bot: false };
    const { r } = await run(repo);
    assert.equal(repo.pulls[7]!.autoMerge, undefined);
    assert.match(r.decision!.reasons.join("; "), /the job's token is a person's/);
  });

  test("without the repository's auto-merge setting the job waits for the branch's checks and then merges", async () => {
    const repo = dependabot();
    repo.settings = { autoMerge: false };
    repo.protection = { main: ["slow"] };
    assert.equal(stateOf((await run(repo)).r), "not-ready");
    repo.checks!.push({ id: 4, name: "slow", head_sha: HEAD, status: "completed", conclusion: "success" });
    assert.equal(stateOf((await run(repo)).r), "auto-merge");
    assert.equal(repo.pulls[7]!.state, "merged");
  });

  test("the merge method: configured, else one the repository allows", async () => {
    const merge = dependabot();
    merge.settings = { squash: false };
    const w = (await run(merge)).writes[1]!.body as { merge_method: string; commit_message: string };
    assert.equal(w.merge_method, "merge");
    assert.match(w.commit_message, /^Bump k8s\.io\/api\n\nReview-bot-auto-merge: /);
    const refused = dependabot();
    refused.settings = { squash: false };
    refused.files![`.review/review-bot.yaml@${BASE}`] = `${CONFIG}  mergeMethod: squash\n`;
    assert.notEqual(stateOf((await run(refused)).r), "auto-merge");
  });

  test("a dry run reports and writes nothing", async () => {
    const repo = dependabot();
    const { r, writes } = await run(repo, { dryRun: true });
    assert.deepEqual(writes, []);
    assert.deepEqual(r.did, ["would: approved, rule dependabot-go", "would: merged (squash), rule dependabot-go"]);
  });
});

describe("review/human", () => {
  test("an ordinary PR gets it when CI, the review and its Important threads are done, and loses it on a push", async () => {
    const repo = ordinary();
    const pr = repo.pulls[7]!;
    const important = { author: "github-actions", bot: true, body: "**Important.** Nil dereference", resolved: false };
    pr.threads = [important];
    repo.checks = [];
    assert.match((await run(repo)).r.decision!.reasons.join("; "), /CI is not finished.*bot's check has not reported/);
    repo.checks = [...green(HEAD), review(HEAD, null)];
    assert.equal(stateOf((await run(repo)).r), "not-ready");
    repo.checks = [...green(HEAD), review(HEAD)];
    assert.match((await run(repo)).r.decision!.reasons.join("; "), /1 open Important thread/);
    assert.deepEqual(pr.labels, []);
    important.resolved = true;
    // What resolves a thread raises no event: the sweep finds it.
    assert.equal(stateOf((await run(repo, {}, prStateTarget("schedule", {}))).r), "human");
    assert.deepEqual(pr.labels, [LABEL]);
    assert.deepEqual((await run(repo)).writes, [], "once");
    pr.head = NEXT;
    assert.equal(stateOf((await run(repo)).r), "not-ready");
    assert.deepEqual(pr.labels, []);
  });

  test("open Nits and people's own threads do not hold it; a skipped review goes to people, a CI failure does not", async () => {
    const repo = ordinary();
    repo.pulls[7]!.threads = [{ author: "github-actions", bot: true, body: "**Nit.** x" }, { author: "bob", body: "Important: y" }];
    assert.equal(stateOf((await run(repo)).r), "human");
    for (const conclusion of ["skipped", "neutral"]) {
      const s = ordinary();
      s.checks = [...green(HEAD), review(HEAD, conclusion)];
      assert.equal(stateOf((await run(s)).r), "human", conclusion);
    }
    const failed = ordinary();
    failed.checks![0]!.conclusion = "failure";
    assert.equal(stateOf((await run(failed)).r), "not-ready");
  });

  test("a second reviewer that has not finished holds it; the newest run of a check counts", async () => {
    const repo = ordinary();
    repo.checks!.push({ ...review(HEAD, null), id: 11, name: "ai-review/security" });
    assert.equal(stateOf((await run(repo)).r), "not-ready");
    repo.checks!.push({ ...review(HEAD, "neutral"), id: 12, name: "ai-review/security" });
    assert.equal(stateOf((await run(repo)).r), "human");
  });

  test("threads past the first page count", async () => {
    const repo = ordinary();
    repo.pulls[7]!.threads = [...Array.from({ length: 120 }, () => ({ author: "bob", body: "ok", resolved: true })), { author: "github-actions", bot: true, body: "Important: late" }];
    assert.equal(stateOf((await run(repo)).r), "not-ready");
  });

  test("a push while the label is being added takes it off again", async () => {
    const repo = ordinary();
    repo.onLabelAdded = () => (repo.pulls[7]!.head = NEXT);
    const { r } = await run(repo);
    assert.match(r.error!, /head moved/);
    assert.deepEqual(repo.pulls[7]!.labels, []);
  });

  test("a person's auto-merge is left alone and the PR still goes to people", async () => {
    const repo = ordinary();
    repo.pulls[7]!.autoMerge = { by: "alice" };
    repo.pulls[7]!.mergeState = "BLOCKED";
    assert.equal(stateOf((await run(repo)).r), "human");
    repo.pulls[7]!.head = NEXT;
    await run(repo);
    assert.deepEqual(repo.pulls[7]!.autoMerge, { by: "alice" });
  });

  test("label and checks: the YAML, then the inputs, then settings.json; ci.require counts unless it is off", async () => {
    const settings = parseAgentSettings('{"reviewBot":{"state":{"label":"from-settings"},"ci":{"require":["build"]}}}');
    const repo = ordinary();
    repo.files = {};
    repo.checks = [green(HEAD)[0]!, review(HEAD)];
    await run(repo, { settings });
    assert.deepEqual(repo.pulls[7]!.labels, ["from-settings"]);
    repo.pulls[7]!.labels = [];
    await run(repo, { settings, label: "from-input", require: "off" });
    assert.deepEqual(repo.pulls[7]!.labels, ["from-input"]);
    repo.pulls[7]!.labels = [];
    repo.files = { [`.review/review-bot.yaml@${BASE}`]: "state:\n  label: from yaml\nci:\n  require: [build, e2e]\n" };
    assert.equal(stateOf((await run(repo, { settings, label: "from-input", require: ["build"] })).r), "not-ready", "the YAML's ci.require names e2e too");
    repo.checks!.push(green(HEAD)[1]!);
    await run(repo, { settings, label: "from-input" });
    assert.deepEqual(repo.pulls[7]!.labels, ["from yaml"]);
  });
});

describe("every check on the head (the default, Q-104)", () => {
  const CI = { id: 20, head_sha: HEAD, name: "CI", status: "completed", conclusion: "success" as string | null, event: "pull_request", path: ".github/workflows/ci.yml", check_suite_id: 1 };
  /** No list of checks anywhere, two CI jobs, and this job's own run going on. */
  const all = (repo: FakeRepo): FakeRepo => {
    delete repo.files![`.review/review-bot.yaml@${BASE}`];
    repo.checks = [...repo.checks!.map((c) => (c.name.startsWith("ai-review/") ? c : { ...c, suite: 1 })), { id: 30, name: "state", head_sha: HEAD, status: "in_progress", conclusion: null, suite: 2 }];
    repo.workflowRuns = [{ ...CI }, { id: 21, head_sha: HEAD, name: "review-bot-state", status: "in_progress", conclusion: null, event: "pull_request_target", path: ".github/workflows/review-bot-state.yml", check_suite_id: 2 }];
    return repo;
  };

  test("green: an ordinary PR goes to people, a Dependabot bump is approved and merged", async () => {
    assert.equal(stateOf((await run(all(ordinary()))).r), "human");
    const repo = all(dependabot());
    assert.equal(stateOf((await run(repo)).r), "auto-merge");
    assert.equal(repo.pulls[7]!.state, "merged");
  });

  test("not green: a check nobody listed failed or runs, a workflow between two jobs, one that could not start", async () => {
    const not: Array<[string, (r: FakeRepo) => void]> = [
      ["failed", (r) => (r.checks![0]!.conclusion = "failure")],
      ["running", (r) => Object.assign(r.checks![0]!, { status: "in_progress", conclusion: null })],
      ["between jobs", (r) => Object.assign(r.workflowRuns![0]!, { status: "in_progress", conclusion: null })],
      ["not started", (r) => r.workflowRuns!.push({ ...CI, id: 22, name: "e2e", path: ".github/workflows/e2e.yml", conclusion: "startup_failure", check_suite_id: 9 })],
      ["pending status", (r) => (r.statuses = [{ sha: HEAD, context: "jenkins", state: "pending" }])],
      ["a required check that has not reported", (r) => (r.protection = { main: ["slow"] })],
    ];
    for (const [what, change] of not) {
      const person = all(ordinary());
      change(person);
      assert.equal(stateOf((await run(person)).r), "not-ready", what);
      const bump = all(dependabot());
      change(bump);
      await run(bump);
      assert.notEqual(bump.pulls[7]!.state, "merged", what);
      assert.equal(bump.pulls[7]!.reviews, undefined, what);
    }
  });

  test("a PR no CI runs for goes to people once the bots are done, and is never merged by a rule", async () => {
    const none = (repo: FakeRepo) => {
      all(repo);
      repo.checks = repo.checks!.filter((c) => c.suite !== 1);
      repo.workflowRuns!.shift();
      return repo;
    };
    const person = await run(none(ordinary()));
    assert.equal(stateOf(person.r), "human");
    assert.match(person.r.decision!.reasons[0]!, /no CI ran on this head/);
    const early = none(ordinary());
    early.checks = early.checks!.filter((c) => c.name === "state");
    assert.equal(stateOf((await run(early)).r), "not-ready", "just pushed");
    const bump = none(dependabot());
    assert.match((await run(bump)).r.verdict!, /required CI is not reported/);
    assert.notEqual(bump.pulls[7]!.state, "merged");
  });

  test("workflow runs that cannot be read are an error, not a green CI", async () => {
    const repo = all(dependabot());
    repo.forbidden = ["/actions/runs"];
    assert.match((await run(repo)).r.error!, /403/);
    assert.notEqual(repo.pulls[7]!.state, "merged");
  });
});

describe("a rule that needs the review", () => {
  const DOCS = `rules:\n  - id: docs\n    mode: act\n    paths: ["docs/**"]\n`;
  const block = (head: string, v: string) => `Reviewed.\n\nAuto-merge (R-10):\n- head: ${head}\n- verdict: ${v}\n- guards: 0 checked, none matched`;
  const docs = (summary: string, conclusion = "success"): FakeRepo => ({
    ...ordinary(),
    files: { [`.review/review-bot.yaml@${BASE}`]: CONFIG, [`.review/automerge.yaml@${BASE}`]: DOCS },
    checks: [...green(HEAD), review(HEAD, conclusion, summary)],
    comparisons: { [HEAD]: { commits: [{ sha: HEAD, author: "alice", committer: "alice" }], files: [{ filename: "docs/a.md", status: "modified" }] } },
  });

  test("merges only on a successful review that published an eligible verdict for this head", async () => {
    assert.equal(stateOf((await run(docs(block(HEAD, "eligible")))).r), "auto-merge");
    const not: Array<[FakeRepo, RegExp]> = [
      [docs("Reviewed."), /states no auto-merge verdict/],
      [docs(block(NEXT, "eligible")), /verdict for another head/],
      [docs(block(HEAD, "not eligible")), /says the PR is not eligible/],
      [docs(block(HEAD, "eligible"), "neutral"), /completed neutral, not success/],
    ];
    for (const [repo, why] of not) {
      const { r } = await run(repo);
      assert.equal(stateOf(r), "human");
      assert.match(r.verdict!, why);
    }
  });
});

describe("events and errors", () => {
  test("which PRs an event is about", () => {
    assert.deepEqual(prStateTarget("pull_request_target", { pull_request: { number: 3 } }), { kind: "pr", number: 3 });
    assert.deepEqual(prStateTarget("workflow_run", { workflow_run: { event: "pull_request_target", head_sha: HEAD } }), { kind: "sha", sha: HEAD });
    // The review workflow resumed by CI runs on the default branch and names no PR.
    assert.deepEqual(prStateTarget("workflow_run", { workflow_run: { event: "workflow_run", head_sha: HEAD } }), { kind: "all" });
    assert.deepEqual(prStateTarget("status", { sha: HEAD }), { kind: "sha", sha: HEAD });
    assert.equal(prStateTarget("status", { sha: "x" }).kind, "none");
    assert.deepEqual(prStateTarget("schedule", {}), { kind: "all" });
    assert.equal(prStateTarget("push", {}).kind, "none");
  });

  test("one PR's error does not stop the others, and nothing is written for it", async () => {
    const repo = ordinary();
    repo.pulls[5] = { number: 5, user: { login: "bob" }, labels: [], head: NEXT, base: SHA_C };
    repo.files![`.review/automerge.yaml@${SHA_C}`] = rule({ extra: "" }).replace(BOT, "bob[bot]");
    repo.pulls[5]!.user = { login: "bob[bot]", type: "Bot" };
    const { results } = await run(repo, {}, prStateTarget("schedule", {}));
    assert.deepEqual(results.map((r) => [r.number, stateOf(r)]), [[5, results[0]!.error], [7, "human"]]);
    assert.match(results[0]!.error!, /compare/);
    assert.deepEqual(repo.pulls[5]!.labels, []);
  });
});

describe("the command", () => {
  const dir = mkdtempSync(join(tmpdir(), "review-bot-state-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = async (repo: FakeRepo, argv: string[], env: Record<string, string> = {}) => {
    let err = "";
    const code = await runCi("pr-state", argv, { stdout: () => {}, stderr: (t: string) => void (err += t) } as never, { env: { GH_TOKEN: "secret-token", GITHUB_REPOSITORY: "o/r", ...env }, fetch: fakeGithub(repo).fetch, sleep: async () => {} });
    return { code, err };
  };

  test("reads the event, writes a safe summary, and exits 1 when a PR failed", async () => {
    const event = join(dir, "event.json");
    const summary = join(dir, "summary.md");
    writeFileSync(event, JSON.stringify({ pull_request: { number: 7 } }));
    const repo = dependabot();
    repo.comparisons![HEAD]!.files.push({ filename: "a\n::error::<b>x.go", status: "added" });
    const env = { GITHUB_EVENT_NAME: "pull_request_target", GITHUB_EVENT_PATH: event, GITHUB_STEP_SUMMARY: summary };
    const ok = await cli(repo, [], env);
    assert.equal(ok.code, 0, ok.err);
    assert.ok(!ok.err.includes("secret-token"));
    const text = readFileSync(summary, "utf8");
    assert.match(text, /#7 aaaaaaa: human/);
    assert.ok(!text.includes("<b>") && !/^::error/m.test(text));
    assert.equal((await cli(repo, ["--pr", "99"])).code, 1);
    assert.equal((await cli(repo, [])).code, 2);
  });

  test("central rules (R-9): an organization guard stops a repository's rule; a copy for another repository is refused", async () => {
    const rules = join(dir, "rules");
    mkdirSync(join(rules, "org"), { recursive: true });
    writeFileSync(join(rules, "org", "guards.yaml"), 'guards:\n  - id: org-hold\n    reason: freeze\n    authors: ["dependabot[bot]"]\n');
    const source = (repo: string) => writeFileSync(join(rules, "rules.json"), JSON.stringify({ kind: "review-bot-rules", repo: "o/rules", sha: SHA_C, for: repo, files: ["org/guards.yaml"] }));
    source("o/r");
    const repo = dependabot();
    const { code, err } = await cli(repo, ["--pr", "7", "--rules-dir", rules]);
    assert.equal(code, 0, err);
    assert.match(err, /guard org-hold/);
    assert.notEqual(repo.pulls[7]!.state, "merged");
    source("o/other");
    assert.equal((await cli(repo, ["--pr", "7", "--rules-dir", rules])).code, 1);
  });
});
