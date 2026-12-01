/** The learn job's GitHub calls (R-5 step 3; L-1, L-8, C-5): REVIEW.md, labelled items, the report issue upserted in place. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LEARN_LABEL, learnIssueMarker } from "../core/index.ts";
import { GitHubClient, ReadOnlyError } from "../platform/github-client.ts";
import { FakeLearnGitHub, LEARN_BOT, PERSON } from "./learn-fake.ts";
import { listLabelled, proposalStats, readReviewMd, upsertReportIssue } from "./learn-github.ts";

const client = (gh: FakeLearnGitHub, readOnly = false) =>
  new GitHubClient({ token: "ghs_test", apiUrl: "https://api.github.test", fetch: gh.fetch, readOnly, retry: { maxAttempts: 2, baseDelayMs: 0 }, sleep: async () => {} });

test("REVIEW.md at the default branch's head, with its blob SHA; none is not an error", async () => {
  const gh = new FakeLearnGitHub();
  gh.addRepo("o/r", { "REVIEW.md": "## Focus on\n\n1. Nil maps.\n" }, "trunk");
  gh.addRepo("o/empty");
  const at = await readReviewMd(client(gh, true), "o/r");
  assert.equal(at.branch, "trunk");
  assert.match(at.commit, /^[0-9a-f]{40}$/);
  assert.equal(at.text, "## Focus on\n\n1. Nil maps.\n");
  assert.match(at.blobSha!, /^[0-9a-f]{40}$/);
  const none = await readReviewMd(client(gh, true), "o/empty");
  assert.equal(none.text, undefined);
  await assert.rejects(readReviewMd(client(gh, true), "o/../x"), /invalid repository/);
  await assert.rejects(readReviewMd(client(gh, true), "o/missing"), /404/);
});

test("labelled items and L-8's measure count only the bot's own PRs", async () => {
  const gh = new FakeLearnGitHub();
  gh.addRepo("o/r");
  gh.addIssue("o/r", { title: "a", labels: [LEARN_LABEL], pr: { head: "agent/review-learn/a", base: "main", merged: true }, state: "closed" });
  gh.addIssue("o/r", { title: "b", labels: [LEARN_LABEL], pr: { head: "agent/review-learn/b", base: "main", merged: false }, state: "closed" });
  gh.addIssue("o/r", { title: "c", labels: [LEARN_LABEL], pr: { head: "agent/review-learn/c", base: "main", merged: true }, state: "closed" });
  gh.addIssue("o/r", { title: "d", labels: [LEARN_LABEL], pr: { head: "agent/review-learn/d", base: "main", merged: false } });
  gh.addIssue("o/r", { title: "a person's", labels: [LEARN_LABEL], pr: { head: "x", base: "main", merged: false }, user: PERSON, state: "closed" });
  gh.addIssue("o/r", { title: "an issue", labels: [LEARN_LABEL] });
  gh.addIssue("o/r", { title: "unlabelled", pr: { head: "y", base: "main", merged: true } });
  const items = await listLabelled(client(gh, true), "o/r");
  assert.equal(items.length, 6);
  assert.deepEqual(proposalStats(items), { open: 1, merged: 2, closedUnmerged: 1, acceptance: 0.666667 });
  assert.deepEqual(proposalStats([]), { open: 0, merged: 0, closedUnmerged: 0 });
});

test("the report issue: created once with the label, then edited in place; unchanged text writes nothing", async () => {
  const gh = new FakeLearnGitHub();
  gh.addRepo("o/reports");
  const marker = learnIssueMarker("o/r", "main");
  const c = client(gh);
  const first = await upsertReportIssue(c, "o/reports", "o/r", "main", { title: "t", body: `${marker}\nweek 1\n` });
  assert.equal(first.action, "created");
  const issue = gh.repos.get("o/reports")!.issues[0]!;
  assert.deepEqual(issue.labels, [LEARN_LABEL]);
  assert.equal((await upsertReportIssue(c, "o/reports", "o/r", "main", { title: "t", body: `${marker}\nweek 1\n` })).action, "unchanged");
  const writes = gh.writes().length;
  // Closed by a person: edited, left closed.
  issue.state = "closed";
  const second = await upsertReportIssue(c, "o/reports", "o/r", "main", { title: "t", body: `${marker}\nweek 2\n` });
  assert.deepEqual(second, { action: "updated", number: first.number });
  assert.equal(issue.body, `${marker}\nweek 2\n`);
  assert.equal(issue.state, "closed");
  assert.equal(gh.writes().length, writes + 1);
  assert.equal(gh.repos.get("o/reports")!.issues.length, 1);
  // Another repository or reviewer has its own issue.
  const other = await upsertReportIssue(c, "o/reports", "o/s", "main", { title: "t", body: `${learnIssueMarker("o/s", "main")}\nx\n` });
  assert.equal(other.action, "created");
  assert.notEqual(other.number, first.number);
});

test("a person's issue carrying the marker, or one without the label, is never edited", async () => {
  const gh = new FakeLearnGitHub();
  gh.addRepo("o/reports");
  const marker = learnIssueMarker("o/r", "main");
  const planted = gh.addIssue("o/reports", { title: "t", body: `${marker}\nplanted\n`, labels: [LEARN_LABEL], user: PERSON });
  const unlabelled = gh.addIssue("o/reports", { title: "t", body: `${marker}\nold\n`, user: LEARN_BOT });
  const r = await upsertReportIssue(client(gh), "o/reports", "o/r", "main", { title: "t", body: `${marker}\nreal\n` });
  assert.equal(r.action, "created");
  assert.equal(planted.body, `${marker}\nplanted\n`);
  assert.equal(unlabelled.body, `${marker}\nold\n`);
  await assert.rejects(upsertReportIssue(client(gh), "o/reports", "o/r", "main", { title: "t", body: "no marker" }), /marker/);
});

test("an ambiguous failure on create does not create a second issue (probe)", async () => {
  const gh = new FakeLearnGitHub();
  gh.addRepo("o/reports");
  const marker = learnIssueMarker("o/r", "main");
  // The create takes effect, but the response is lost.
  const original = gh.fetch;
  let failed = false;
  const fetch: typeof gh.fetch = async (url, init) => {
    const res = await original(url, init);
    if (!failed && init.method === "POST") {
      failed = true;
      return new Response("{}", { status: 502 });
    }
    return res;
  };
  const c = new GitHubClient({ token: "ghs_test", apiUrl: "https://api.github.test", fetch, retry: { maxAttempts: 3, baseDelayMs: 0 }, sleep: async () => {} });
  const r = await upsertReportIssue(c, "o/reports", "o/r", "main", { title: "t", body: `${marker}\nx\n` });
  assert.equal(r.action, "created");
  assert.equal(gh.repos.get("o/reports")!.issues.length, 1);
});

test("the reads go through a read-only client; the upsert does not", async () => {
  const gh = new FakeLearnGitHub();
  gh.addRepo("o/reports");
  await assert.rejects(
    upsertReportIssue(client(gh, true), "o/reports", "o/r", "main", { title: "t", body: `${learnIssueMarker("o/r", "main")}\n` }),
    ReadOnlyError,
  );
});
