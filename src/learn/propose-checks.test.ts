/** Check PRs (R-6 step 5; L-5 step 5, L-8) against a fake GitHub: files and the REVIEW.md line in one PR from agent/*, the same budget and markers. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkMarker, LEARN_LABEL, renderCheckPr } from "../core/index.ts";
import { assertInert, assertNoCommandLines } from "../core/markdown-testing.ts";
import { GitHubClient } from "../platform/github-client.ts";
import { DirectoryStore } from "../store/index.ts";
import { FakeLearnGitHub, readyCheck, REVIEW_MD, validatedProposal } from "./learn-fake.ts";
import { openLearnPr } from "./learn-github.ts";
import { proposeForRepo } from "./propose.ts";

async function setup(checks = [readyCheck("0123456789ab")], proposals: ReturnType<typeof validatedProposal>[] = []) {
  const root = await mkdtemp(join(tmpdir(), "learn-checks-pr-"));
  const store = new DirectoryStore(root, "main");
  for (const c of checks) await store.putCheckProposal(c);
  for (const p of proposals) await store.putProposal(p);
  const gh = new FakeLearnGitHub();
  gh.addRepo("o/r", { "REVIEW.md": REVIEW_MD });
  const client = new GitHubClient({ token: "ghs_app", apiUrl: "https://api.github.test", fetch: gh.fetch, retry: { maxAttempts: 2, baseDelayMs: 0 }, sleep: async () => {} });
  const run = (maxOpen?: number) => proposeForRepo({ client, store, repo: "o/r", name: "main", serverUrl: "https://github.com", ...(maxOpen === undefined ? {} : { maxOpen }) });
  return { gh, client, run, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("a ready check becomes one PR adding its files and removing the REVIEW.md line on the branch; not twice", async () => {
  const s = await setup();
  try {
    const r = await s.run();
    assert.deepEqual(r.opened.map((o) => o.id), ["0123456789ab"]);
    const repo = s.gh.repos.get("o/r")!;
    const pr = repo.issues.find((i) => i.pr !== undefined)!;
    assert.deepEqual(pr.pr, { head: "agent/review-learn/0123456789ab", base: "main", merged: false });
    assert.deepEqual(pr.labels, [LEARN_LABEL]);
    assert.ok(pr.body.startsWith(checkMarker("0123456789ab", "main")));
    assert.match(pr.title, /^Check: correctness findings in pkg\/\*\*\/\*\.go move to CI, REVIEW\.md line removed \(learn check 0123456789ab\)$/);
    assert.match(pr.body, /Wire it in before merging/);
    const tree = repo.trees.get(repo.branches.get("agent/review-learn/0123456789ab")!)!;
    assert.equal(tree.get(".review/checks/0123456789ab/must-flag/pkg/a/a.go"), "s.items[k] = v\n");
    assert.doesNotMatch(tree.get("REVIEW.md")!, /Nil maps/);
    const main = repo.trees.get(repo.branches.get("main")!)!;
    assert.equal(main.get("REVIEW.md"), REVIEW_MD);
    assert.equal(main.has(".review/checks/0123456789ab/check.sh"), false);
    const again = await s.run();
    assert.deepEqual(again.opened, []);
    assert.match(again.skipped[0]!.reason, /already proposed: PR \d+, open/);
  } finally {
    await s.cleanup();
  }
});

test("the review budget is shared with learn proposals; a changed REVIEW.md stops only a check that deletes a line", async () => {
  const keepLine = readyCheck("ba9876543210");
  delete keepLine.reviewMd.delete;
  delete keepLine.reviewMd.editedSha256;
  keepLine.reviewMd.keep = "the findings cite no REVIEW.md line";
  const s = await setup([readyCheck("0123456789ab"), keepLine], [validatedProposal("aaaaaaaaaaaa")]);
  try {
    const first = await s.run(1);
    assert.deepEqual(first.opened.map((o) => o.id), ["aaaaaaaaaaaa"], "learn proposals first");
    assert.deepEqual(first.waiting.sort(), ["0123456789ab", "ba9876543210"]);
    s.gh.commitFiles("o/r", { "REVIEW.md": `${REVIEW_MD}- Another.\n` });
    const second = await s.run(3);
    assert.deepEqual(second.opened.map((o) => o.id), ["ba9876543210"]);
    assert.match(second.skipped.find((x) => x.id === "0123456789ab")!.reason, /REVIEW\.md on main changed since the check was built/);
  } finally {
    await s.cleanup();
  }
});

test("a check whose files are already on the default branch is skipped; a learn PR never writes .github/ or leaves the tree", async () => {
  const s = await setup();
  try {
    s.gh.commitFiles("o/r", { ".review/checks/0123456789ab/check.sh": "#!/bin/sh\n" });
    const r = await s.run();
    assert.deepEqual(r.opened, []);
    assert.match(r.skipped[0]!.reason, /already on the default branch/);
    const base = { branch: "main", commit: s.gh.repos.get("o/r")!.branches.get("main")! };
    for (const path of [".github/workflows/x.yml", "../x", "a/./b", "pkg/my dir/x.go", "app/[id]/page.ts"]) {
      const writes = s.gh.writes().length;
      // A good file first: nothing may be written before every path is checked.
      await assert.rejects(
        openLearnPr(s.client, "o/r", { branch: "agent/review-learn/cccccccccccc", base, files: [{ path: "ok.txt", text: "x" }, { path, text: "x" }], commitMessage: "m", title: "t", body: "b" }),
        /does not write/,
      );
      assert.equal(s.gh.writes().length, writes, `${path}: a branch or commit was made`);
      assert.equal(s.gh.repos.get("o/r")!.branches.has("agent/review-learn/cccccccccccc"), false, path);
    }
  } finally {
    await s.cleanup();
  }
});

test("the check PR body: the pattern, fixtures, default-branch hits and the removed line, inert apart from our links", () => {
  const hostile = "[x](https://evil.example) <img src=x> @admin other/repo#1 | a |";
  const c = readyCheck("0123456789ab", { pattern: hostile });
  c.results.defaultBranch.hits = [{ path: `${hostile}.go`, line: 1, text: hostile }];
  const { body } = renderCheckPr(c, { serverUrl: "https://github.com", commit: "c".repeat(40) });
  assert.match(body, /## Fixtures from history/);
  assert.match(body, /Checked 4 file\(s\) at `dddddddddddd`: 1 hit\(s\)/);
  assert.match(body, /removes the line the check replaces .*`Nil maps\.`/);
  assertNoCommandLines(body);
  const ours = /^\| ---(?: \| ---)* \|$/;
  const live = body
    .split("\n")
    .filter((l) => !ours.test(l) && !l.startsWith("<!-- review-bot:learn-check "))
    .join("\n")
    .replace(/```sh\nsh \.review\/checks\/0123456789ab\/test\.sh && sh \.review\/checks\/0123456789ab\/check\.sh\n```/, "")
    .replace(/\[PR \d+( thread)?\]\(https:\/\/github\.com\/o\/r\/pull\/\d+(#discussion_r\d+)?\)/g, "PR");
  assertInert(live);
});
