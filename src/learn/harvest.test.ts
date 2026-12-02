/**
 * The harvest job end to end over a fetch-level fake GitHub: no network, no
 * real token (AGENTS.md).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitHubClient } from "../platform/github-client.ts";
import { DirectoryStore } from "../store/index.ts";
import { GitHubHarvestSource } from "./github-source.ts";
import { harvest, recordArtifact } from "./harvest.ts";
import { API, BLOB, FakeHarvestGitHub, findingRoot, reviewRecord, writeZip } from "./testing.ts";

const WF = ".github/workflows/review-bot.yml";
const FP7 = "7".repeat(64);
const FP8 = "8".repeat(64);

function recordZip(dir: string, record: unknown, scripts?: unknown): Buffer {
  const entries = [
    { name: `${dir}/01-intake.json`, data: "{}" },
    { name: `${dir}/08-record.json`, data: JSON.stringify(record) },
  ];
  if (scripts !== undefined) entries.push({ name: `${dir}/scripts.json`, data: JSON.stringify(scripts) });
  return writeZip(entries);
}

/** Two reviewed PRs: #7 (closed, finding answered [wrong]) and #8 (open, finding open). */
function seeded(): FakeHarvestGitHub {
  const gh = new FakeHarvestGitHub();
  gh.runs.set(1, { id: 1, path: WF, event: "pull_request_target" });
  gh.runs.set(2, { id: 2, path: WF, event: "workflow_run" });
  gh.artifacts.push({
    id: 11,
    name: "review-bot-record-main-pr7-1-1",
    createdAt: "2026-11-20T10:00:00Z",
    runId: 1,
    zip: recordZip("run-1", reviewRecord({ pr: 7, runId: "1", commentId: 71, fingerprint: FP7 }), { schemaVersion: 1, scripts: [], droppedScripts: 0 }),
  });
  gh.artifacts.push({
    id: 12,
    name: "review-bot-record-main-pr8-2-1",
    createdAt: "2026-11-21T10:00:00Z",
    runId: 2,
    zip: recordZip("run-2", reviewRecord({ pr: 8, runId: "2", commentId: 81, fingerprint: FP8, at: "2026-11-21T10:00:00Z" })),
  });
  gh.pulls.set(7, { state: "closed", author: "alice" });
  gh.pulls.set(8, { state: "open", author: "bob" });
  gh.threads.set(7, [
    {
      comments: [
        findingRoot(71, "1", FP7),
        { id: 72, login: "maint", type: "User", association: "MEMBER", body: "[wrong] initialised in New()", createdAt: "2026-11-20T11:00:00Z" },
      ],
      up: 1,
    },
    // A person's thread: not the bot's, ignored.
    { comments: [{ id: 73, login: "maint", type: "User", association: "MEMBER", body: "rename this", createdAt: "2026-11-20T11:00:00Z" }] },
  ]);
  gh.threads.set(8, [{ comments: [findingRoot(81, "2", FP8, "2026-11-21T10:00:00Z")] }]);
  return gh;
}

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "harvest-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string, prefix: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(join(d, e.name), `${prefix}${e.name}/`);
      else out[`${prefix}${e.name}`] = await readFile(join(d, e.name), "utf8");
    }
  };
  await walk(dir, "");
  return out;
}

function run(gh: FakeHarvestGitHub, root: string, over: { now?: string; since?: string; prs?: number[] } = {}) {
  const client = new GitHubClient({ token: "ghs_test", apiUrl: API, fetch: gh.fetch, sleep: async () => {}, retry: { maxAttempts: 2 } });
  return harvest({
    repo: "o/r",
    name: "main",
    store: new DirectoryStore(root, "main"),
    source: new GitHubHarvestSource(client, "o/r"),
    workflowPath: WF,
    now: () => new Date(over.now ?? "2026-11-22T00:00:00Z"),
    ...(over.since ? { since: over.since } : {}),
    ...(over.prs ? { prs: over.prs } : {}),
  });
}

test("metrics record (O-1) from GitHub's timeline, read over several pages, and the threads' locations", async () => {
  await withRoot(async (root) => {
    const gh = seeded();
    gh.timelinePageSize = 2;
    const bot = { login: "review-bot[bot]", __typename: "Bot" };
    gh.pulls.set(7, {
      state: "closed",
      merged: true,
      author: "alice",
      isDraft: false,
      createdAt: "2026-11-20T09:00:00Z",
      mergedAt: "2026-11-20T15:00:00Z",
      closedAt: "2026-11-20T15:00:00Z",
      timeline: [
        { __typename: "PullRequestReview", databaseId: 900, submittedAt: "2026-11-20T10:00:00Z", createdAt: "2026-11-20T10:00:00Z", state: "COMMENTED", author: bot },
        { __typename: "PullRequestCommit", commit: { oid: "3".repeat(40), committedDate: "2026-11-20T10:20:00Z" } },
        { __typename: "HeadRefForcePushedEvent", createdAt: "2026-11-20T10:40:00Z", afterCommit: { oid: "4".repeat(40) } },
        { __typename: "ReviewRequestedEvent", createdAt: "2026-11-20T11:00:00Z", requestedReviewer: { __typename: "Team" } },
        { __typename: "LabeledEvent", createdAt: "2026-11-20T12:00:00Z", label: { name: "review/human" } },
        // A pending review is not on the PR yet.
        { __typename: "PullRequestReview", databaseId: 950, submittedAt: null, createdAt: "2026-11-20T12:30:00Z", state: "PENDING", author: { login: "maint", __typename: "User" } },
        { __typename: "PullRequestReview", databaseId: 951, submittedAt: "2026-11-20T13:00:00Z", createdAt: "2026-11-20T13:00:00Z", state: "CHANGES_REQUESTED", author: { login: "maint", __typename: "User" } },
        { __typename: "MergedEvent", createdAt: "2026-11-20T15:00:00Z" },
        { __typename: "ClosedEvent", createdAt: "2026-11-20T15:00:00Z" },
      ],
    });
    gh.threads.set(7, [
      { comments: [findingRoot(71, "1", FP7)] },
      // pkg/a.go:4 is the published finding's line (test-fixtures); a person's thread at :20-22 is a miss, one on the whole file is not.
      { comments: [{ id: 73, login: "maint", type: "User", association: "MEMBER", body: "leak", createdAt: "2026-11-20T11:00:00Z" }], outdated: true, path: "pkg/a.go", originalStartLine: 20, originalLine: 22 },
      { comments: [{ id: 74, login: "maint", type: "User", association: "MEMBER", body: "split", createdAt: "2026-11-20T11:00:00Z" }], outdated: true, path: "pkg/a.go", subjectType: "FILE" },
    ]);
    const report = await run(gh, root);
    assert.deepEqual(report.errors, []);
    const m = (await new DirectoryStore(root, "main").getPrMetrics("o/r", 7))!;
    assert.equal(m.state, "merged");
    assert.equal(m.rounds, 1);
    assert.deepEqual(m.humanThreads, { total: 2, changed: 2 });
    assert.deepEqual(m.missed.locations, [{ path: "pkg/a.go", startLine: 20, endLine: 22, droppedNearby: false }]);
    assert.deepEqual(m.timings, {
      readyAt: "2026-11-20T09:00:00Z",
      firstBotReviewAt: "2026-11-20T10:00:00Z",
      humanRequestAt: "2026-11-20T12:00:00Z",
      humanRequestBy: "label",
      endedAt: "2026-11-20T15:00:00Z",
      timeToFirstBotReviewMs: 3_600_000,
      botPhaseMs: 2 * 3_600_000,
      timeToHumanRequestMs: 3 * 3_600_000,
      authorTurnaroundMs: [20 * 60_000],
      humanReviewMs: 3 * 3_600_000,
      timeToFirstHumanReviewMs: 3_600_000,
      backToAuthor: 1,
      totalMs: 6 * 3_600_000,
    });
    // PR 7: five timeline pages of two nodes and one threads query; PR 8: one of each.
    assert.equal(gh.seen.filter((x) => x.url === `${API}/graphql`).length, 5 + 1 + 1 + 1);
    // A second harvest of the same data changes no file.
    const before = await snapshot(root);
    await run(gh, root, { now: "2026-11-23T00:00:00Z", prs: [7] });
    assert.deepEqual(await snapshot(root), before);
  });
});

test("artifact names: this reviewer's gate and review records only", () => {
  assert.deepEqual(recordArtifact("review-bot-record-main-pr7-123-1", "main"), { kind: "review", pr: 7 });
  assert.deepEqual(recordArtifact("review-bot-record-main-gate-123-2", "main"), { kind: "gate" });
  assert.equal(recordArtifact("review-bot-record-main-x-pr7-123-1", "main"), undefined);
  assert.equal(recordArtifact("review-bot-record-mainx-pr7-123-1", "main"), undefined);
  assert.equal(recordArtifact("review-bot-record-m.in-pr7-123-1", "m-in"), undefined);
  assert.equal(recordArtifact("review-bot-agent-dir", "main"), undefined);
});

test("two PRs harvested: records and saved scripts stored, outcomes derived, state kept", async () => {
  await withRoot(async (root) => {
    const gh = seeded();
    const report = await run(gh, root);
    assert.deepEqual(report.errors, []);
    assert.deepEqual(report.artifacts, { listed: 2, harvested: 2, refused: [] });
    assert.deepEqual(report.records, { read: 2, stored: 2 });
    assert.deepEqual(report.state, { schemaVersion: 1, artifactsSince: "2026-11-21T10:00:00Z", openPrs: [8] });
    const files = Object.keys(await snapshot(root)).sort();
    // Per PR: run record, outcomes, metrics; PR 7 also saved scripts; and harvest.json.
    assert.equal(files.length, 8, files.join("\n"));
    assert.ok(files.includes("o/r/main/metrics/pr-7.json") && files.includes("o/r/main/metrics/pr-8.json"));
    assert.ok(files.some((f) => /^o\/r\/main\/runs\/pr-7\/1-[0-9a-f]{12}\.scripts\.json$/.test(f)));
    const store = new DirectoryStore(root, "main");
    const o7 = await store.getOutcomes("o/r", 7);
    assert.deepEqual(
      o7!.findings.map((f) => [f.commentId, f.outcome, f.reason, f.actorRole, f.reactions.up]),
      [["71", "wrong", "initialised in New()", "maintainer", 1]],
    );
    assert.deepEqual(o7!.metrics, { published: 1, fixed: 0, wrong: 1, intentional: 0, notWorthIt: 0, unlabelled: 0, open: 0 });
    assert.equal((await store.getOutcomes("o/r", 8))!.metrics.open, 1);

    // The token went only to the API origin; storage got none; nothing was written to GitHub.
    for (const s of gh.seen) {
      if (s.url.startsWith(BLOB)) assert.equal(s.auth, false, s.url);
      else assert.ok(s.url.startsWith(API), s.url);
      assert.ok(s.method === "GET" || (s.method === "POST" && s.url === `${API}/graphql`), `${s.method} ${s.url}`);
    }
  });
});

test("harvesting twice gives the same store; the second run only re-reads the open PR", async () => {
  await withRoot(async (root) => {
    const gh = seeded();
    await run(gh, root);
    const first = await snapshot(root);
    gh.seen = [];
    const again = await run(gh, root, { now: "2026-11-23T00:00:00Z" });
    assert.deepEqual(again.errors, []);
    assert.deepEqual(await snapshot(root), first);
    assert.deepEqual(again.records, { read: 1, stored: 0 }); // the newest artifact, from the inclusive cursor
    assert.deepEqual(
      again.prs.map((p) => [p.number, p.changed]),
      [[8, false]],
    );
    assert.ok(!gh.seen.some((s) => s.url.endsWith("/pulls/7")));
  });
});

test("an outcome that changes later is rewritten", async () => {
  await withRoot(async (root) => {
    const gh = seeded();
    await run(gh, root);
    gh.threads.get(8)![0]!.resolved = true;
    gh.threads.get(8)![0]!.outdated = true;
    gh.threads.get(8)![0]!.resolvedBy = "bob";
    gh.pulls.set(8, { state: "closed", author: "bob" });
    const r = await run(gh, root, { now: "2026-11-23T00:00:00Z" });
    assert.deepEqual(
      r.prs.map((p) => [p.number, p.state, p.changed]),
      [[8, "closed", true]],
    );
    const o8 = await new DirectoryStore(root, "main").getOutcomes("o/r", 8);
    assert.deepEqual([o8!.findings[0]!.outcome, o8!.findings[0]!.signal, o8!.findings[0]!.byPrAuthor], ["fixed", "resolved-after-change", true]);
    assert.deepEqual(r.state.openPrs, []);
  });
});

test("artifacts from another workflow, a pull_request run, or of another PR are not harvested (H-77)", async () => {
  await withRoot(async (root) => {
    const gh = seeded();
    // A fork PR's own workflow uploads a record under the review workflow's name.
    gh.runs.set(3, { id: 3, path: WF, event: "pull_request" });
    gh.runs.set(4, { id: 4, path: ".github/workflows/other.yml", event: "pull_request_target" });
    const forged = reviewRecord({ pr: 7, runId: "3", commentId: 999, fingerprint: FP7 });
    gh.artifacts.push({ id: 13, name: "review-bot-record-main-pr7-3-1", createdAt: "2026-11-21T11:00:00Z", runId: 3, zip: recordZip("run-3", forged) });
    gh.artifacts.push({ id: 14, name: "review-bot-record-main-pr7-4-1", createdAt: "2026-11-21T12:00:00Z", runId: 4, zip: recordZip("run-4", forged) });
    // Accepted workflow, but the archive carries a record of another PR and of another repository.
    gh.artifacts.push({ id: 15, name: "review-bot-record-main-pr9-1-1", createdAt: "2026-11-21T13:00:00Z", runId: 1, zip: recordZip("run-5", forged) });
    gh.artifacts.push({
      id: 16,
      name: "review-bot-record-main-gate-2-1",
      createdAt: "2026-11-21T14:00:00Z",
      runId: 2,
      zip: writeZip([{ name: "run-x.json", data: JSON.stringify(reviewRecord({ pr: 7, runId: "6", commentId: 999, fingerprint: FP7, repo: "evil/r" })) }]),
    });
    // Not ours at all: never downloaded.
    gh.artifacts.push({ id: 17, name: "review-bot-agent-dir", createdAt: "2026-11-21T15:00:00Z", runId: 1, zip: Buffer.from("") });
    const r = await run(gh, root);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(
      r.artifacts.refused.map((x) => x.name),
      ["review-bot-record-main-pr7-3-1", "review-bot-record-main-pr7-4-1"],
    );
    assert.deepEqual(r.records, { read: 2, stored: 2 });
    const records = await new DirectoryStore(root, "main").listRunRecords("o/r");
    assert.deepEqual(
      records.map((x) => x.run.runId),
      ["1", "2"],
    );
    for (const id of [13, 14, 17]) assert.ok(!gh.seen.some((s) => s.url.endsWith(`/artifacts/${id}/zip`)), `artifact ${id} downloaded`);
    // Artifact 17 is not a record artifact, so the cursor stops at 16.
    assert.equal(r.state.artifactsSince, "2026-11-21T14:00:00Z");
  });
});

test("a failed download holds the cursor there and is retried; other work goes on", async () => {
  await withRoot(async (root) => {
    const gh = seeded();
    gh.failing.add(11);
    const r = await run(gh, root);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0]!, /review-bot-record-main-pr7-1-1/);
    assert.equal(r.state.artifactsSince, "2026-11-20T10:00:00Z");
    assert.deepEqual(r.state.openPrs, [8]);
    gh.failing.clear();
    const again = await run(gh, root);
    assert.deepEqual(again.errors, []);
    assert.equal(again.state.artifactsSince, "2026-11-21T10:00:00Z");
    assert.ok(await new DirectoryStore(root, "main").getOutcomes("o/r", 7));
  });
});

test("artifact listing pages until it reaches the cursor", async () => {
  await withRoot(async (root) => {
    const gh = seeded();
    gh.pageSize = 1;
    const r = await run(gh, root);
    assert.equal(r.artifacts.harvested, 2);
    gh.seen = [];
    await run(gh, root);
    // Newest first: page 1 holds the cursor's artifact, page 2 is older, and listing stops there.
    assert.equal(gh.seen.filter((s) => s.url.includes("/actions/artifacts?")).length, 2);
  });
});

test("a PR asked for without run records is skipped, not stored empty", async () => {
  await withRoot(async (root) => {
    const gh = seeded();
    gh.artifacts = [];
    const r = await run(gh, root, { prs: [5] });
    assert.deepEqual(r.prs, []);
    assert.deepEqual(await new DirectoryStore(root, "main").listOutcomePrs("o/r"), []);
  });
});

test("R-10 shadow: a PR a rule would have merged is watched after it ended, so a later revert reaches its record; the watch ends", async () => {
  await withRoot(async (root) => {
    const gh = new FakeHarvestGitHub();
    gh.runs.set(1, { id: 1, path: WF, event: "pull_request_target" });
    const rec = reviewRecord({ pr: 7, runId: "1", commentId: 71, fingerprint: FP7 });
    rec.findings = [];
    rec.run.autoMerge = {
      headSha: rec.run.headSha,
      eligible: true,
      rule: { id: "docs", level: "repository", source: ".review/automerge.yaml", mode: "shadow" },
      blockers: [],
      rules: [{ id: "docs", level: "repository", source: ".review/automerge.yaml", mode: "shadow", eligible: true, failed: [] }],
      guards: { checked: 0, matched: [] },
      errors: [],
    };
    gh.artifacts.push({ id: 11, name: "review-bot-record-main-pr7-1-1", createdAt: "2026-11-20T10:00:00Z", runId: 1, zip: recordZip("run-1", rec) });
    const merged = { state: "closed" as const, merged: true, author: "alice", createdAt: "2026-11-20T09:00:00Z", mergedAt: "2026-11-20T12:00:00Z", closedAt: "2026-11-20T12:00:00Z" };
    gh.pulls.set(7, { ...merged, timeline: [{ __typename: "MergedEvent", createdAt: "2026-11-20T12:00:00Z" }] });
    gh.threads.set(7, []);
    const store = new DirectoryStore(root, "main");

    const first = await run(gh, root, { now: "2026-11-21T00:00:00Z" });
    assert.deepEqual(first.errors, []);
    assert.deepEqual(first.state.watchPrs, [{ number: 7, until: "2026-12-04T12:00:00.000Z" }]);
    assert.equal((await store.getPrMetrics("o/r", 7))!.autoMerge!.clean, true);

    // A week later GitHub's revert lands; the watched PR is read again although it is closed and no artifact touched it.
    gh.pulls.set(7, {
      ...merged,
      timeline: [
        { __typename: "MergedEvent", createdAt: "2026-11-20T12:00:00Z" },
        {
          __typename: "CrossReferencedEvent",
          createdAt: "2026-11-27T09:00:00Z",
          source: { __typename: "PullRequest", number: 9, title: 'Revert "docs"', body: "Reverts o/r#7", merged: true, mergedAt: "2026-11-27T10:00:00Z", repository: { nameWithOwner: "o/r" } },
        },
      ],
    });
    const second = await run(gh, root, { now: "2026-11-28T00:00:00Z", since: "2026-11-25T00:00:00Z" });
    assert.equal(second.artifacts.listed, 0, "no artifact touched it");
    assert.deepEqual(second.prs.map((p) => p.number), [7]);
    const m = (await store.getPrMetrics("o/r", 7))!;
    assert.equal(m.autoMerge!.followed!.reverted, true);
    assert.equal(m.autoMerge!.clean, false);

    // After the watch period it is no longer watched (the inclusive artifact cursor may still list its artifact).
    const third = await run(gh, root, { now: "2026-12-05T00:00:00Z", since: "2026-11-25T00:00:00Z" });
    assert.deepEqual(third.prs, []);
    assert.equal(third.state.watchPrs, undefined);
  });
});
