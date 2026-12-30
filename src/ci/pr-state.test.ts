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

const GO_MOD = "module example.com/op\n\ngo 1.24.0\n\nrequire k8s.io/api v0.33.0\n";
const BUMPED = GO_MOD.replace("v0.33.0", "v0.34.0");

const rule = (o: { mode?: string; extra?: string } = {}) => `rules:
  - id: dependabot-go
    mode: ${o.mode ?? "act"}
    withoutReview: true
    dependencyBump: true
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
      [`go.mod@${BASE}`]: GO_MOD,
      [`go.mod@${HEAD}`]: BUMPED,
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
    assert.deepEqual(writes.map((c) => [c.method, c.path]), [["PUT", "/pulls/7/merge"]], "one write: no approval, no label");
    const body = writes[0]!.body as { sha: string; merge_method: string; commit_message: string };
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
    assert.equal((first.writes[0]!.body as { variables: { head: string } }).variables.head, HEAD);
    assert.deepEqual((await run(repo)).writes, [], "a repeated event changes nothing");
  });

  test("a push withdraws it: off until the new head's own CI passed; a foreign commit keeps it off", async () => {
    const repo = dependabot();
    repo.protection = { main: ["build", "slow"] };
    await run(repo);
    assert.ok(repo.pulls[7]!.autoMerge);
    repo.pulls[7]!.head = NEXT;
    repo.comparisons![NEXT] = { commits: [bumpCommit(HEAD), { sha: NEXT, author: "mallory", committer: "mallory", verified: true }], files: bumpFiles() };
    repo.files![`go.mod@${NEXT}`] = BUMPED;
    const pushed = await run(repo, {}, prStateTarget("pull_request_target", { pull_request: { number: 7 } }));
    assert.equal(stateOf(pushed.r), "not-ready");
    assert.equal(repo.pulls[7]!.autoMerge, undefined);
    // An old head's CI result arriving late finds no PR.
    assert.deepEqual((await run(repo, {}, prStateTarget("workflow_run", { workflow_run: { event: "pull_request", head_sha: HEAD } }))).results, []);
    repo.checks!.push(...green(NEXT), review(NEXT, "skipped"));
    const later = await run(repo);
    assert.equal(stateOf(later.r), "human");
    assert.match(later.r.verdict!, /is by mallory, not dependabot\[bot\]/);
    assert.equal(repo.pulls[7]!.autoMerge, undefined);
    assert.deepEqual(repo.pulls[7]!.labels, ["dependencies", LABEL]);
  });

  test("Dependabot's own rebase: auto-merge is renewed for the new head once it passed", async () => {
    const repo = dependabot();
    repo.protection = { main: ["slow"] };
    await run(repo);
    repo.pulls[7]!.head = NEXT;
    repo.comparisons![NEXT] = { commits: [bumpCommit(NEXT)], files: bumpFiles() };
    repo.files![`go.mod@${NEXT}`] = BUMPED;
    repo.checks!.push(...green(NEXT));
    assert.match((await run(repo)).r.did.join(), /auto-merge off \(it was for an earlier head\),auto-merge on/);
    assert.ok(repo.pulls[7]!.autoMerge!.body!.endsWith(`head=${NEXT}`));
  });

  const not: Array<[string, (r: FakeRepo) => void, RegExp]> = [
    ["another changed file", (r) => r.comparisons![HEAD]!.files.push({ filename: "main.go", status: "modified" }), /main\.go outside its paths/],
    ["a file renamed to go.sum", (r) => (r.comparisons![HEAD]!.files[1] = { filename: "go.sum", previous_filename: "evil.go", status: "renamed" }), /evil\.go/],
    ["failing CI", (r) => (r.checks![1]!.conclusion = "failure"), /required CI is failed/],
    ["pending CI", (r) => Object.assign(r.checks![1]!, { status: "in_progress", conclusion: null }), /required CI is pending/],
    ["CI that has not reported", (r) => (r.checks = []), /required CI is pending/],
    ["one check that has not reported", (r) => r.checks!.pop(), /required CI is pending/],
    ["CI that was skipped", (r) => (r.checks![1]!.conclusion = "skipped"), /e2e was skipped/],
    ["no named check", (r) => (r.files![`.review/review-bot.yaml@${BASE}`] = "{}"), /required CI is (not named|pending)/],
    ["a failing check nobody named", (r) => r.checks!.push({ id: 3, name: "osv-scan", head_sha: HEAD, status: "completed", conclusion: "failure" }), /./],
    ["another author", (r) => (r.pulls[7]!.user = { login: "mallory" }), /author mallory not allowed/],
    ["a person called like the bot", (r) => (r.pulls[7]!.user = { login: "dependabot" }), /author dependabot not allowed/],
    ["a foreign commit", (r) => r.comparisons![HEAD]!.commits.unshift({ sha: NEXT, author: "mallory", committer: "mallory", verified: true }), /by mallory/],
    ["a commit that only claims the bot as its author", (r) => (r.comparisons![HEAD]!.commits[0] = { sha: HEAD, author: BOT, committer: "mallory", verified: true }), /committed by mallory/],
    ["an unsigned commit", (r) => (r.comparisons![HEAD]!.commits[0]!.verified = false), /no signature/],
    ["more commits than were read", (r) => (r.comparisons![HEAD]!.total = 300), /only 1 of 300/],
    ["a replace directive", (r) => (r.files![`go.mod@${HEAD}`] = `${BUMPED}replace k8s.io/api => github.com/mallory/api v0.34.0\n`), /changes replace/],
    ["a matching guard", (r) => (r.files![`.review/guards.yaml@${BASE}`] = `guards:\n  - id: hold\n    reason: freeze\n    paths: ["go.mod"]\n`), /guard hold/],
    ["an unreadable guard file", (r) => (r.files![`.review/guards.yaml@${BASE}`] = "guards: [}"), /guard unreadable-guard-file/],
    ["shadow mode", (r) => (r.files![`.review/automerge.yaml@${BASE}`] = rule({ mode: "shadow" })), /eligible under rule dependabot-go .*shadow/],
    ["an open thread", (r) => (r.pulls[7]!.threads = [{ author: "bob", body: "wait" }]), /1 open thread/],
    ["a review under way", (r) => r.checks!.push(review(HEAD, null)), /./],
    ["an invalid configuration", (r) => (r.files![`.review/review-bot.yaml@${BASE}`] = "nonsense: 1"), /./],
    ["a needed approval", (r) => (r.pulls[7]!.reviewDecision = "REVIEW_REQUIRED"), /./],
    ["requested changes", (r) => (r.pulls[7]!.reviews = [{ state: "CHANGES_REQUESTED", login: "bob" }]), /./],
    ["a conflict", (r) => (r.pulls[7]!.mergeable = "CONFLICTING"), /./],
    ["a draft", (r) => (r.pulls[7]!.draft = true), /./],
  ];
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

  test("a rule goes to people, with the reason, when the branch needs an approval; the bot gives none (P-8)", async () => {
    const repo = dependabot();
    repo.checks!.push(review(HEAD, "skipped"));
    repo.pulls[7]!.reviewDecision = "REVIEW_REQUIRED";
    const { r, calls } = await run(repo);
    assert.equal(stateOf(r), "human");
    assert.match(r.decision!.reasons.join("; "), /needs an approving review, which the bot never gives/);
    assert.ok(!calls.some((c) => c.path.includes("/reviews") || JSON.stringify(c.body ?? "").includes("addPullRequestReview")));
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
    const w = (await run(merge)).writes[0]!.body as { merge_method: string; commit_message: string };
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
    assert.deepEqual(r.did, ["would: merged (squash), rule dependabot-go"]);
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
    assert.match(text, /#7 aaaaaaa: not-ready/);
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
