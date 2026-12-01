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
    assert.equal(files.length, 6, files.join("\n"));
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
