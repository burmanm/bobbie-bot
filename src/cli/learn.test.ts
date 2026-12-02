/** `review-bot learn` (R-5): the cluster report from the store alone, deterministic, validated like report. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { LearnReport } from "../core/index.ts";
import { findingOutcome as outcome, prOutcomesWith as prWith } from "../core/test-fixtures.ts";
import { DirectoryStore } from "../store/index.ts";
import { runLearnCommand } from "./learn.ts";
import { main } from "./main.ts";

export function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

/** A store with one "wrong" cluster over PRs 1-3 in o/r, and a lone finding in other/s. */
export async function withLearnStore(body: (root: string, store: DirectoryStore) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "learn-cli-"));
  try {
    const store = new DirectoryStore(root, "main");
    for (const n of [1, 2, 3]) {
      await store.putOutcomes(prWith(n, [outcome({ commentId: String(500 + n), fingerprint: String(n).repeat(64), ruleRefs: ["REVIEW.md: Focus on 1"], runId: `run-${n}` })]));
    }
    await store.putOutcomes(prWith(9, [outcome({ commentId: "900", fingerprint: "9".repeat(64) })], "other/s"));
    await body(root, store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("usage errors exit 2 before the store is read", async () => {
  for (const args of [
    [],
    ["nope"],
    ["report"],
    ["report", "--store", ""],
    ["report", "--store", "s", "--repo", "x"],
    ["report", "--store", "s", "--name", "../x"],
    ["report", "--store", "s", "--since", "yesterday"],
    ["report", "--store", "s", "--min-prs", "0"],
    ["report", "--store", "s", "--min-prs", "two"],
    ["report", "--store", "s", "--format", "html"],
    ["report", "--store", "s", "--server-url", "http://github.com"],
    ["report", "--store", "s", "positional"],
    ["report", "--store", "s", "--review-md", "REVIEW.md"],
    ["report", "--store", "s", "--repo", "o/r", "--review-md", "x/y=REVIEW.md"],
    ["report", "--store", "s", "--repo", "o/r", "--review-md", "a", "--review-md", "o/r=b"],
    ["report", "--store", "s", "--prune-days", "0"],
  ]) {
    const c = io();
    assert.equal(await runLearnCommand(args, c.io, { env: {} }), 2, args.join(" "));
    assert.match(c.err.join(""), /review-bot learn report --store/);
    assert.deepEqual(c.out, []);
  }
});

test("Markdown and JSON from the store; the same store gives the same bytes", async () => {
  await withLearnStore(async (root) => {
    const md1 = io();
    assert.equal(await main(["learn", "report", "--store", root], md1.io), 0);
    const md2 = io();
    assert.equal(await runLearnCommand(["report", "--store", root], md2.io, { env: {} }), 0);
    assert.equal(md1.out.join(""), md2.out.join(""));
    assert.match(md1.out.join(""), /### Proposed actions/);
    assert.match(md1.out.join(""), /github\.com\/o\/r\/pull\/1#discussion_r501/);
    assert.match(md1.err.join(""), /2 repositories, 1 cluster\(s\) at the threshold/);

    const json = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--repo", "o/r", "--format", "json", "--min-prs", "4"], json.io, { env: { GITHUB_SERVER_URL: "https://ghe.example" } }), 0);
    const r = JSON.parse(json.out.join("")) as LearnReport;
    assert.ok(Value.Check(LearnReport, r));
    assert.equal(r.repo, "o/r");
    assert.equal(r.minPrs, 4);
    assert.equal(r.repos[0]!.clusters[0]!.meetsThreshold, false);

    const enterprise = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--repo", "o/r"], enterprise.io, { env: { GITHUB_SERVER_URL: "https://ghe.example" } }), 0);
    assert.match(enterprise.out.join(""), /https:\/\/ghe\.example\/o\/r\/pull\/1/);
  });
});

test("a store that cannot be read exits 1", async () => {
  await withLearnStore(async (root) => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(join(root, "o", "r", "main", "outcomes"), { recursive: true });
    await writeFile(join(root, "o", "r", "main", "outcomes", "pr-7.json"), "{not json");
    const c = io();
    assert.equal(await runLearnCommand(["report", "--store", root], c.io, { env: {} }), 1);
    assert.match(c.err.join(""), /pr-7\.json/);
  });
});

test("--review-md adds L-6's per-line data from the repository's run records; unreadable files exit 1", async () => {
  await withLearnStore(async (root, store) => {
    const { writeFile } = await import("node:fs/promises");
    const { runRecordWith, finding } = await import("../core/test-fixtures.ts");
    await store.putRunRecord(runRecordWith({ pr: 1, runId: "run-1", at: "2026-11-01T00:00:00Z", findings: [finding({ status: "published", ruleRefs: ["REVIEW.md: Focus on 1"] })] }));
    const md = join(root, "REVIEW.md");
    await writeFile(md, "## Focus on\n\n1. Nil maps.\n2. Context deadlines.\n");
    const c = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--repo", "o/r", "--review-md", md, "--format", "json", "--prune-days", "30"], c.io, { env: {} }), 0, c.err.join(""));
    const r = JSON.parse(c.out.join("")) as LearnReport;
    const rules = r.repos[0]!.rules!;
    assert.equal(rules.lines.find((l) => l.label === "Focus on 1")!.citations, 3);
    assert.equal(rules.window.days, 30);
    assert.equal(rules.spotCheck.length, 1);

    const named = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--review-md", `o/r=${md}`], named.io, { env: {} }), 0);
    assert.match(named.out.join(""), /REVIEW\.md` lines \(L-6\)/);
    assert.doesNotMatch(named.out.join("").split("## `other/s`")[1] ?? "", /REVIEW\.md` lines/);

    const missing = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--repo", "o/r", "--review-md", join(root, "nope.md")], missing.io, { env: {} }), 1);
    const unknown = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--review-md", `x/y=${md}`], unknown.io, { env: {} }), 1);
    assert.match(unknown.err.join(""), /x\/y, which has no data/);
  });
});

test("report --from-github --out: REVIEW.md and learn PRs read-only, one directory per repository; publish posts each issue once", async () => {
  const { FakeLearnGitHub } = await import("../learn/learn-fake.ts");
  const { readFile, readdir } = await import("node:fs/promises");
  const { LEARN_LABEL, learnIssueMarker } = await import("../core/index.ts");
  await withLearnStore(async (root) => {
    const gh = new FakeLearnGitHub();
    gh.addRepo("o/r", { "REVIEW.md": "## Focus on\n\n1. Nil maps.\n" });
    gh.addRepo("other/s");
    gh.addRepo("o/reports");
    gh.addIssue("o/r", { title: "learn", labels: [LEARN_LABEL], pr: { head: "agent/review-learn/x", base: "main", merged: true }, state: "closed" });
    const env = { GH_TOKEN: "gho_user_token_is_fine_for_reads", GITHUB_API_URL: "https://api.github.test" };
    const out = join(root, "..", `learn-out-${process.pid}`);
    const c = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--from-github", "--out", out], c.io, { env, fetch: gh.fetch }), 0, c.err.join(""));
    assert.deepEqual(gh.writes(), [], "the report only reads");
    const summary = JSON.parse(c.out.join("")) as { written: Array<{ repo: string }>; failed: string[] };
    assert.deepEqual(summary.written.map((w) => w.repo), ["o/r", "other/s"]);
    assert.deepEqual((await readdir(join(out, "o", "r", "main"))).sort(), ["issue.md", "learn.json", "learn.md", "report.json"]);
    const learn = JSON.parse(await readFile(join(out, "o", "r", "main", "learn.json"), "utf8")) as LearnReport;
    assert.equal(learn.repo, "o/r");
    assert.deepEqual(learn.repos[0]!.proposals, { open: 0, merged: 1, closedUnmerged: 0, acceptance: 1 });
    assert.equal(learn.repos[0]!.rules!.lines.find((l) => l.label === "Focus on 1")!.citations, 3);
    const body = await readFile(join(out, "o", "r", "main", "issue.md"), "utf8");
    assert.ok(body.startsWith(`${learnIssueMarker("o/r", "main")}\n`));
    assert.match(body, /# review-bot report: /, "the Loop A report is in the issue too");
    assert.match(body, /### Learn PRs \(L-8\)/);

    // publish, with the reports repository's token: one issue per repository, then edits in place.
    const pubEnv = { GH_TOKEN: "ghs_installation", GITHUB_API_URL: "https://api.github.test", GITHUB_REPOSITORY: "o/reports" };
    for (let i = 0; i < 2; i++) {
      const p = io();
      assert.equal(await runLearnCommand(["publish", "--dir", out], p.io, { env: pubEnv, fetch: gh.fetch }), 0, p.err.join(""));
      const r = JSON.parse(p.out.join("")) as { results: Array<{ repo: string; action: string }> };
      assert.deepEqual(r.results.map((x) => x.action), i === 0 ? ["created", "created"] : ["unchanged", "unchanged"]);
    }
    const issues = gh.repos.get("o/reports")!.issues;
    assert.deepEqual(issues.map((i) => i.title), ["review-bot learn: o/r (ai-review/main)", "review-bot learn: other/s (ai-review/main)"]);
    assert.equal(gh.repos.get("o/r")!.issues.length, 1, "nothing is written to a reviewed repository");

    // A user's token cannot publish (C-5).
    const user = io();
    assert.equal(await runLearnCommand(["publish", "--dir", out, "--issue-repo", "o/reports"], user.io, { env: { GH_TOKEN: "gho_x" }, fetch: gh.fetch }), 2);
    assert.match(user.err.join(""), /C-5/);
    const { rm } = await import("node:fs/promises");
    await rm(out, { recursive: true, force: true });
  });
});

test("report --from-github: a repository that cannot be read is reported, not written, and the others are written (exit 1)", async () => {
  const { FakeLearnGitHub } = await import("../learn/learn-fake.ts");
  await withLearnStore(async (root) => {
    const gh = new FakeLearnGitHub();
    gh.addRepo("o/r");
    const c = io();
    const out = join(root, "out");
    assert.equal(await runLearnCommand(["report", "--store", root, "--from-github", "--out", out], c.io, { env: { GH_TOKEN: "ghs_x", GITHUB_API_URL: "https://api.github.test" }, fetch: gh.fetch }), 1);
    assert.match(c.err.join(""), /learn other\/s: failed/);
    const result = JSON.parse(c.out.join("")) as { failed: string[]; written: Array<{ repo: string }> };
    assert.deepEqual(result.failed, ["other/s"]);
    // The unread repository is not written, so publish cannot replace its last complete issue.
    assert.deepEqual(result.written.map((w) => w.repo), ["o/r"]);
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(out, "other", "s")), false);
    const none = io();
    assert.equal(await runLearnCommand(["report", "--store", root, "--from-github"], none.io, { env: {} }), 2);
  });
});

test("publish: usage errors, and nothing to publish", async () => {
  for (const args of [["publish"], ["publish", "--dir", "d", "--issue-repo", "x"], ["publish", "--dir", "d", "--name", "../x", "--issue-repo", "o/r"]]) {
    const c = io();
    assert.equal(await runLearnCommand(args, c.io, { env: { GH_TOKEN: "ghs_x" } }), 2, args.join(" "));
  }
  await withLearnStore(async (root) => {
    const c = io();
    assert.equal(await runLearnCommand(["publish", "--dir", root, "--issue-repo", "o/reports"], c.io, { env: { GH_TOKEN: "ghs_x" } }), 1);
    assert.match(c.err.join(""), /no issue\.md/);
  });
});

test("draft: with a scripted learner, proposals go into the store; a second run drafts nothing new; usage errors", async () => {
  const { writeFile } = await import("node:fs/promises");
  await withLearnStore(async (root, store) => {
    const md = join(root, "REVIEW.md");
    await writeFile(md, "## Focus on\n\n1. Nil maps.\n\n## Don't flag\n\n- Style.\n");
    const script = join(root, "script.json");
    await writeFile(
      script,
      JSON.stringify({ learner: [{ toolCalls: [{ name: "submit_proposal", arguments: { op: "add", section: "Don't flag", text: "Per-request caches.", rationale: "Three maintainers." } }] }] }),
    );
    const c = io();
    assert.equal(await runLearnCommand(["draft", "--store", root, "--repo", "o/r", "--review-md", md, "--script", script], c.io, { env: {} }), 0, c.err.join(""));
    const out = JSON.parse(c.out.join("")) as { stored: Array<{ id: string; status: string }> };
    assert.deepEqual(out.stored.map((s) => s.status), ["drafted"]);
    const [p] = await store.listProposals("o/r");
    assert.deepEqual(p!.edit, { op: "add", section: "Don't flag", text: "Per-request caches." });
    assert.deepEqual(p!.cluster.prs, [1, 2, 3]);

    const again = io();
    assert.equal(await runLearnCommand(["draft", "--store", root, "--repo", "o/r", "--review-md", md, "--script", script], again.io, { env: {} }), 0);
    assert.deepEqual((JSON.parse(again.out.join("")) as { stored: unknown[] }).stored, []);

    for (const args of [
      ["draft", "--store", root, "--repo", "o/r", "--review-md", md],
      ["draft", "--store", root, "--repo", "o/r", "--script", script],
      ["draft", "--store", root, "--repo", "o/r", "--review-md", md, "--from-github", "--script", script],
      ["draft", "--store", root, "--repo", "o/r", "--review-md", md, "--model", "nomodel"],
      ["draft", "--store", root, "--review-md", md, "--script", script],
      ["draft", "--store", root, "--repo", "o/r", "--review-md", md, "--script", script, "--max-cost", "0"],
      // R-9: --target and --rules-repo go together; the level is org or repo.
      ["draft", "--store", root, "--repo", "o/r", "--review-md", md, "--script", script, "--target", "org"],
      ["draft", "--store", root, "--repo", "o/r", "--review-md", md, "--script", script, "--rules-repo", "o/rules", "--target", "team"],
      ["draft", "--store", root, "--repo", "o/r", "--review-md", md, "--script", script, "--rules-repo", "rules", "--target", "org"],
    ]) {
      const u = io();
      assert.equal(await runLearnCommand(args, u.io, { env: {} }), 2, args.join(" "));
    }
  });
});

test("validate: usage errors exit 2; an unknown proposal or a bad variants file exits 1 before any replay", async () => {
  for (const args of [
    ["validate"],
    ["validate", "--store", "s", "--repo", "o/r", "--proposal", "xyz", "--knowledge-dir", "k", "--variants", "v", "--out", "o"],
    ["validate", "--store", "s", "--repo", "o/r", "--proposal", "0123456789ab", "--variants", "v", "--out", "o"],
    ["validate", "--store", "s", "--repo", "o/r", "--proposal", "0123456789ab", "--knowledge-dir", "k", "--variants", "v", "--out", "o", "--runs", "0"],
    ["validate", "--store", "s", "--repo", "o/r", "--proposal", "0123456789ab", "--knowledge-dir", "k", "--variants", "v", "--out", "o", "--repo-dir", "x"],
    ["validate", "--store", "s", "--repo", "o/r", "--proposal", "0123456789ab", "--rules-ref", "o/rules@x", "--variants", "v", "--out", "o"],
  ]) {
    const c = io();
    assert.equal(await runLearnCommand(args, c.io, { env: {} }), 2, args.join(" "));
  }
  await withLearnStore(async (root) => {
    const base = ["validate", "--store", root, "--repo", "o/r", "--knowledge-dir", root, "--out", join(root, "out")];
    const missing = io();
    assert.equal(await runLearnCommand([...base, "--proposal", "0123456789ab", "--variants", join(root, "v.json")], missing.io, { env: {} }), 1);
    assert.match(missing.err.join(""), /no proposal 0123456789ab for o\/r/);
  });
});

test("propose: an installation token opens the validated proposal's PR; a user's token is refused (C-5); usage errors", async () => {
  const { FakeLearnGitHub } = await import("../learn/learn-fake.ts");
  const { validatedProposal, REVIEW_MD } = await import("../learn/learn-fake.ts");
  for (const args of [["propose"], ["propose", "--store", "s", "--max-open", "x"], ["propose", "--store", "s", "--repo", "bad"], ["propose", "--store", "s", "--rules-repo", "bad"]]) {
    const c = io();
    assert.equal(await runLearnCommand(args, c.io, { env: { GH_TOKEN: "ghs_x" } }), 2, args.join(" "));
  }
  await withLearnStore(async (root) => {
    const gh = new FakeLearnGitHub();
    gh.addRepo("o/r", { "REVIEW.md": "## Focus on\n" });
    gh.addRepo("other/s");
    const user = io();
    assert.equal(await runLearnCommand(["propose", "--store", root], user.io, { env: { GH_TOKEN: "gho_user" }, fetch: gh.fetch }), 2);
    assert.match(user.err.join(""), /C-5/);
    const c = io();
    assert.equal(await runLearnCommand(["propose", "--store", root], c.io, { env: { GH_TOKEN: "ghs_app", GITHUB_API_URL: "https://api.github.test" }, fetch: gh.fetch }), 0, c.err.join(""));
    const out = JSON.parse(c.out.join("")) as { results: Array<{ repo: string; opened: unknown[] }> };
    assert.deepEqual(out.results.map((r) => [r.repo, r.opened.length]), [["o/r", 0], ["other/s", 0]], "no proposals: nothing to do, nothing read");
    assert.deepEqual(gh.writes(), []);
  });
  await withLearnStore(async (root, store) => {
    await store.putProposal(validatedProposal("0123456789ab"));
    const gh = new FakeLearnGitHub();
    gh.addRepo("o/r", { "REVIEW.md": REVIEW_MD });
    gh.addRepo("other/s");
    const c = io();
    assert.equal(await runLearnCommand(["propose", "--store", root, "--repo", "o/r", "--max-open", "1"], c.io, { env: { GH_TOKEN: "ghs_app", GITHUB_API_URL: "https://api.github.test" }, fetch: gh.fetch }), 0, c.err.join(""));
    assert.match(c.err.join(""), /learn propose o\/r: 1 opened/);
    assert.equal(gh.repos.get("o/r")!.issues.filter((i) => i.pr !== undefined).length, 1);
  });
});

test("checks (R-6): the census and the check candidates from the store; usage errors", async () => {
  const { runRecordWith, finding, findingOutcome, prOutcomesWith } = await import("../core/test-fixtures.ts");
  for (const args of [["checks"], ["checks", "--store", "s", "--format", "x"], ["checks", "--store", "s", "--since", "soon"], ["checks", "--store", "s", "--replay"], ["checks", "--store", "s", "--repo-dir", "x"]]) {
    const c = io();
    assert.equal(await runLearnCommand(args, c.io, { env: {} }), 2, args.join(" "));
  }
  await withLearnStore(async (root, store) => {
    for (const n of [1, 2, 3]) {
      const fp = String(n + 4).repeat(64);
      const script = { id: "script-1", step: "reviewer", toolCallId: "c", source: `return await tools.grep({ pattern: "x\\\\[", path: "pkg" })`, sourceTruncated: false, sourceRedacted: false, outcome: "ok" as const, nestedCalls: [{ tool: "grep", isError: false }], nestedTruncated: false };
      await store.putRunRecord(runRecordWith({ pr: 10 + n, runId: `r${n}`, at: `2026-11-0${n}T00:00:00Z`, findings: [finding({ status: "published", fingerprint: fp, scriptId: "script-1" })] }), { schemaVersion: 1, scripts: [script], droppedScripts: 0 });
      await store.putOutcomes(prOutcomesWith(10 + n, [findingOutcome({ runId: `r${n}`, fingerprint: fp, outcome: "fixed", mechanizable: true, path: "api/x.go" })]));
    }
    const c = io();
    assert.equal(await runLearnCommand(["checks", "--store", root, "--repo", "o/r", "--format", "json"], c.io, { env: {} }), 0, c.err.join(""));
    const r = JSON.parse(c.out.join("")) as { kind: string; repos: Array<{ census: { total: { detector: number } }; candidates: Array<{ byClass: { detector: number } }> }> };
    assert.equal(r.kind, "learn-checks");
    assert.equal(r.repos[0]!.census.total.detector, 3);
    assert.equal(r.repos[0]!.candidates[0]!.byClass.detector, 3);
    const md = io();
    assert.equal(await main(["learn", "checks", "--store", root], md.io), 0);
    assert.match(md.out.join(""), /### Check candidates \(L-5\)/);
  });
});

test("draft --from-github --rules-repo (R-9): a repository with no REVIEW.md of its own is drafted against its central one, and the proposal targets it", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { FakeLearnGitHub } = await import("../learn/learn-fake.ts");
  await withLearnStore(async (root, store) => {
    const gh = new FakeLearnGitHub();
    gh.addRepo("o/r", { "README.md": "no REVIEW.md here" });
    gh.addRepo("o/rules", { "repos/r/REVIEW.md": "## Don't flag\n\n- Style.\n", "org/REVIEW.md": "## Focus on\n\n1. Org.\n" });
    const script = join(root, "script.json");
    await writeFile(script, JSON.stringify({ learner: [{ toolCalls: [{ name: "submit_proposal", arguments: { op: "add", section: "Don't flag", text: "Per-request caches.", rationale: "r" } }] }] }));
    const env = { GH_TOKEN: "ghs_x", GITHUB_API_URL: "https://api.github.test" };
    const c = io();
    assert.equal(await runLearnCommand(["draft", "--store", root, "--repo", "o/r", "--from-github", "--rules-repo", "o/rules", "--script", script], c.io, { env, fetch: gh.fetch }), 0, c.err.join(""));
    assert.match(c.err.join(""), /no REVIEW\.md of its own; drafting against o\/rules:repos\/r\/REVIEW\.md/);
    const [p] = await store.listProposals("o/r");
    assert.deepEqual(p!.target, { repo: "o/rules", path: "repos/r/REVIEW.md" });
    assert.equal(p!.status, "drafted");
    // Without --rules-repo there is nothing to edit.
    const none = io();
    assert.equal(await runLearnCommand(["draft", "--store", join(root, "other"), "--repo", "o/r", "--from-github", "--script", script], none.io, { env, fetch: gh.fetch }), 1);
    assert.match(none.err.join(""), /o\/r has no REVIEW\.md on main: nothing to edit/);
    assert.ok(gh.writes().length === 0, "drafting reads only");
  });
});
