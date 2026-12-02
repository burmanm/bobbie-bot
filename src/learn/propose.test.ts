/** Learn PRs (R-5 step 6; L-4 step 7, L-8) against a fake GitHub: budget, no duplicates, agent/* branches only, an unchanged REVIEW.md. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEARN_LABEL, type LearnProposal, proposalMarker, renderProposalPr } from "../core/index.ts";
import { assertInert, assertNoCommandLines } from "../core/markdown-testing.ts";
import { GitHubClient } from "../platform/github-client.ts";
import { DirectoryStore } from "../store/index.ts";
import { FakeLearnGitHub, PERSON, REVIEW_MD, validatedProposal } from "./learn-fake.ts";
import { notReady, proposeForRepo } from "./propose.ts";


async function setup(proposals: LearnProposal[], reviewMd = REVIEW_MD) {
  const root = await mkdtemp(join(tmpdir(), "learn-propose-"));
  const store = new DirectoryStore(root, "main");
  for (const p of proposals) await store.putProposal(p);
  const gh = new FakeLearnGitHub();
  gh.addRepo("o/r", { "REVIEW.md": reviewMd });
  const client = new GitHubClient({ token: "ghs_app", apiUrl: "https://api.github.test", fetch: gh.fetch, retry: { maxAttempts: 2, baseDelayMs: 0 }, sleep: async () => {} });
  const run = (maxOpen?: number) => proposeForRepo({ client, store, repo: "o/r", name: "main", serverUrl: "https://github.com", ...(maxOpen === undefined ? {} : { maxOpen }) });
  return { root, store, gh, run, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test("a validated proposal becomes a labelled PR from agent/review-learn/<id>; the default branch is never written; a second run opens nothing", async () => {
  const s = await setup([validatedProposal("0123456789ab")]);
  try {
    const r = await s.run();
    assert.deepEqual(r.opened.map((o) => o.id), ["0123456789ab"]);
    const repo = s.gh.repos.get("o/r")!;
    const pr = repo.issues.find((i) => i.pr !== undefined)!;
    assert.deepEqual(pr.pr, { head: "agent/review-learn/0123456789ab", base: "main", merged: false });
    assert.deepEqual(pr.labels, [LEARN_LABEL]);
    assert.ok(pr.body.startsWith(proposalMarker("0123456789ab", "main")));
    assert.match(pr.title, /^REVIEW\.md: add a line to “Don't flag” \(learn 0123456789ab\)$/);
    // The branch has the edit; main is untouched.
    const branchHead = repo.branches.get("agent/review-learn/0123456789ab")!;
    assert.match(repo.trees.get(branchHead)!.get("REVIEW.md")!, /- Per-request caches \(0123456789ab\)\.\n$/);
    assert.equal(repo.trees.get(repo.branches.get("main")!)!.get("REVIEW.md"), REVIEW_MD);
    for (const w of s.gh.writes()) {
      const target = JSON.stringify(w.body ?? {});
      assert.ok(!/"(branch|ref|head)":"(refs\/heads\/)?main"/.test(target), `wrote to main: ${w.method} ${w.path}`);
    }
    assert.deepEqual(s.gh.writes().map((w) => `${w.method} ${w.path}`), ["POST /repos/o/r/git/refs", "PUT /repos/o/r/contents/REVIEW.md", "POST /repos/o/r/pulls", `POST /repos/o/r/issues/${pr.number}/labels`]);

    const again = await s.run();
    assert.deepEqual(again.opened, []);
    assert.match(again.skipped[0]!.reason, /already proposed: PR \d+, open/);
  } finally {
    await s.cleanup();
  }
});

test("L-8: a rejected (closed) or merged proposal does not come back; the review budget leaves the rest waiting", async () => {
  const ids = ["000000000001", "000000000002", "000000000003", "000000000004"];
  const s = await setup(ids.map((id) => validatedProposal(id)));
  try {
    const repo = s.gh.repos.get("o/r")!;
    s.gh.addIssue("o/r", { title: "rejected", labels: [LEARN_LABEL], body: `${proposalMarker(ids[0]!, "main")}\n`, state: "closed", pr: { head: `agent/review-learn/${ids[0]}`, base: "main", merged: false } });
    // An open learn PR of another proposal uses one slot of two.
    s.gh.addIssue("o/r", { title: "other", labels: [LEARN_LABEL], body: "x", pr: { head: "agent/review-learn/ffffffffffff", base: "main", merged: false } });
    // A person's issue naming a proposal also counts as "already proposed".
    s.gh.addIssue("o/r", { title: "please not", labels: [LEARN_LABEL], body: `no: ${proposalMarker(ids[1]!, "main")}`, user: PERSON });
    const r = await s.run(2);
    assert.deepEqual(r.opened.map((o) => o.id), [ids[2]]);
    assert.deepEqual(r.waiting, [ids[3]]);
    assert.deepEqual(r.skipped.map((x) => x.id), [ids[0], ids[1]]);
    assert.match(r.skipped[0]!.reason, /PR \d+, closed/);
    assert.match(r.skipped[1]!.reason, /issue \d+, open/);
    assert.equal(repo.issues.filter((i) => i.pr !== undefined && i.state === "open").length, 2);
  } finally {
    await s.cleanup();
  }
});

test("a REVIEW.md changed since drafting is not overwritten; nothing is written", async () => {
  const s = await setup([validatedProposal("0123456789ab")]);
  try {
    s.gh.commitFiles("o/r", { "REVIEW.md": `${REVIEW_MD}- Another line.\n` });
    const r = await s.run();
    assert.deepEqual(r.opened, []);
    assert.match(r.skipped[0]!.reason, /changed since drafting/);
    assert.deepEqual(s.gh.writes(), []);
  } finally {
    await s.cleanup();
  }
});

test("only drafted proposals with a passing replay by a real model are proposed", () => {
  assert.equal(notReady(validatedProposal("0123456789ab")), undefined);
  assert.match(notReady(validatedProposal("0123456789ab", {}, { scripted: true }))!, /scripted model/);
  assert.match(notReady(validatedProposal("0123456789ab", {}, { verdict: "inconclusive" }))!, /was inconclusive/);
  assert.match(notReady(validatedProposal("0123456789ab", {}, { editedSha256: "0".repeat(64) }))!, /another text/);
  const { validation: _v, ...unvalidated } = validatedProposal("0123456789ab");
  assert.match(notReady(unvalidated)!, /not validated/);
  assert.match(notReady({ ...validatedProposal("0123456789ab"), status: "declined" })!, /declined/);
});

test("a branch left at the base by an earlier attempt is reused; one with commits is an error for that proposal", async () => {
  const s = await setup([validatedProposal("0123456789ab"), validatedProposal("ba9876543210")]);
  try {
    const repo = s.gh.repos.get("o/r")!;
    repo.branches.set("agent/review-learn/0123456789ab", repo.branches.get("main")!);
    repo.branches.set("agent/review-learn/ba9876543210", "deadbeef".repeat(5));
    const r = await s.run();
    assert.deepEqual(r.opened.map((o) => o.id), ["0123456789ab"]);
    assert.match(r.errors[0]!.error, /already exists with other commits/);
  } finally {
    await s.cleanup();
  }
});

test("the PR body: the edit, evidence with thread links, the replay table; model and reply text inert (H-51)", () => {
  const hostile = "[x](https://evil.example) <img src=x> @admin other/repo#1 | a | b |\n/approve";
  const p = validatedProposal("0123456789ab", { rationale: `${hostile}\n\n\`\`\`\n@dependabot merge\n\`\`\`` });
  p.cluster.findings[0]!.reason = hostile;
  const { body } = renderProposalPr({ ...p, edit: { op: "add", section: "Don't flag", text: "x @admin [y](https://e.example) | z" } }, { serverUrl: "https://github.com", commit: "c".repeat(40) });
  assert.match(body, /## The edit/);
  assert.match(body, /## Evidence/);
  assert.match(body, /\[PR 1 thread\]\(https:\/\/github\.com\/o\/r\/pull\/1#discussion_r101\)/);
  assert.match(body, /Verdict: \*\*pass\*\*, 3 run\(s\)/);
  assert.match(body, /\| unwanted \| `pkg\/c1\.go`:3 \| 3 of 3 \| 0 of 3 \|/);
  assertNoCommandLines(body);
  const ours = /^\| ---(?: \| ---)* \|$/;
  const live = body
    .split("\n")
    .filter((l) => !ours.test(l) && !l.startsWith("<!-- review-bot:learn-proposal "))
    .join("\n")
    .replace(/\[PR \d+( thread)?\]\(https:\/\/github\.com\/o\/r\/pull\/\d+(#discussion_r\d+)?\)/g, "PR")
    // safeText's own form for a code block another bot would act on: entities inside <pre>.
    .replace(/<pre><code>|<\/code><\/pre>/g, "");
  assertInert(live);
});

test("R-9: a proposal for the rules repository becomes a PR there, editing only its target, under that repository's own budget", async () => {
  const ORG_MD = "# Organization\n\n## Don't flag\n\n- Generated code.\n";
  const toRules = (id: string, path = "org/REVIEW.md") => validatedProposal(id, { target: { repo: "o/review-rules", path } }, {}, ORG_MD);
  const s = await setup([toRules("0000000000a1"), toRules("0000000000a2"), toRules("0000000000a3", "repos/r/REVIEW.md"), validatedProposal("0000000000b1")]);
  try {
    s.gh.addRepo("o/review-rules", { "org/REVIEW.md": ORG_MD, "repos/r/REVIEW.md": ORG_MD, "README.md": "rules" });
    // Without --rules-repo nothing goes to another repository.
    const without = await s.run();
    assert.deepEqual(without.opened.map((o) => o.id), ["0000000000b1"]);
    assert.ok(without.skipped.every((x) => /not the rules repository named with --rules-repo/.test(x.reason)));
    assert.ok(!s.gh.writes().some((w) => w.path.includes("review-rules")));

    // An open learn PR in the rules repository uses one of its two slots; the reviewed repository's open PR does not.
    s.gh.addIssue("o/review-rules", { title: "other", labels: [LEARN_LABEL], body: "x", pr: { head: "agent/review-learn/ffffffffffff", base: "main", merged: false } });
    const r = await proposeForRepo({ client: clientFor(s.gh), store: s.store, repo: "o/r", rulesRepo: "o/review-rules", name: "main", serverUrl: "https://github.com", maxOpen: 2 });
    assert.deepEqual(r.opened, [{ id: "0000000000a1", number: r.opened[0]!.number, repo: "o/review-rules" }]);
    assert.deepEqual(r.waiting, ["0000000000a2", "0000000000a3"]);
    const rules = s.gh.repos.get("o/review-rules")!;
    const pr = rules.issues.find((i) => i.pr?.head === "agent/review-learn/0000000000a1")!;
    assert.match(pr.title, /^org\/REVIEW\.md: add a line to “Don't flag” \(learn 0000000000a1\)$/);
    assert.match(pr.body, /organization's rules repository \(R-9\)\. The lesson was learned on `o\/r`; `org\/REVIEW.md` applies to every repository/);
    assert.ok(pr.body.startsWith(proposalMarker("0000000000a1", "main")));
    assertNoCommandLines(pr.body);
    const branch = rules.trees.get(rules.branches.get("agent/review-learn/0000000000a1")!)!;
    assert.match(branch.get("org/REVIEW.md")!, /- Per-request caches \(0000000000a1\)\.\n$/);
    assert.equal(branch.get("repos/r/REVIEW.md"), ORG_MD, "only the target changes");
    assert.equal(rules.trees.get(rules.branches.get("main")!)!.get("org/REVIEW.md"), ORG_MD, "the default branch is never written");
    const writes = s.gh.writes().filter((w) => w.path.includes("review-rules")).map((w) => `${w.method} ${w.path}`);
    assert.deepEqual(writes.slice(0, 2), ["POST /repos/o/review-rules/git/refs", "PUT /repos/o/review-rules/contents/org/REVIEW.md"]);

    // Changed since drafting: not overwritten. Already proposed (marker in the rules repository): not again.
    s.gh.commitFiles("o/review-rules", { "repos/r/REVIEW.md": `${ORG_MD}- Changed.\n` });
    const again = await proposeForRepo({ client: clientFor(s.gh), store: s.store, repo: "o/r", rulesRepo: "o/review-rules", name: "main", serverUrl: "https://github.com", maxOpen: 5 });
    const reason = (id: string) => again.skipped.find((x) => x.id === id)?.reason ?? "";
    assert.match(reason("0000000000a1"), /already proposed: PR \d+, open/);
    assert.match(reason("0000000000a3"), /repos\/r\/REVIEW\.md on main changed since drafting/);
    assert.deepEqual(again.opened.map((o) => o.id), ["0000000000a2"]);
  } finally {
    await s.cleanup();
  }
});

function clientFor(gh: FakeLearnGitHub): GitHubClient {
  return new GitHubClient({ token: "ghs_app", apiUrl: "https://api.github.test", fetch: gh.fetch, retry: { maxAttempts: 2, baseDelayMs: 0 }, sleep: async () => {} });
}
