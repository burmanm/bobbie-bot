import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gateRunRecord, prMetrics, prOutcomes, type RunRecord, type SavedScripts } from "../core/index.ts";
import { DirectoryStore, StoreError } from "./index.ts";

function record(over: { repo?: string; pr?: number; runId?: string; startedAt?: string; summary?: string } = {}): RunRecord {
  const at = new Date(over.startedAt ?? "2026-11-20T10:00:00Z");
  return gateRunRecord({
    repo: over.repo ?? "k8ssandra/cass-operator",
    prNumber: over.pr ?? 7,
    baseSha: "1".repeat(40),
    headSha: "2".repeat(40),
    runId: over.runId ?? "100-1",
    trigger: "pull_request_target",
    startedAt: at,
    finishedAt: at,
    conclusion: "skipped",
    summary: over.summary ?? "x",
    kind: "superseded",
    piVersion: "1.5.2",
    botVersion: "0.0.0",
    fingerprintVersion: 1,
  });
}

async function withStore(fn: (s: DirectoryStore, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "store-"));
  try {
    await fn(new DirectoryStore(root, "main"), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function tree(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = `${prefix}${e.name}`;
    if (e.isDirectory()) out.push(...(await tree(join(dir, e.name), `${p}/`)));
    else out.push(p);
  }
  return out.sort();
}

test("run records are content-addressed: storing again changes nothing, another attempt is kept", async () => {
  await withStore(async (s, root) => {
    const a = await s.putRunRecord(record());
    assert.equal(a.changed, true);
    const mtime = (await stat(a.path)).mtimeMs;
    const again = await s.putRunRecord(record());
    assert.deepEqual(again, { path: a.path, changed: false });
    assert.equal((await stat(a.path)).mtimeMs, mtime);
    // A second attempt of the same GitHub run shares the run id.
    const b = await s.putRunRecord(record({ summary: "attempt 2", startedAt: "2026-11-20T11:00:00Z" }));
    assert.equal(b.changed, true);
    assert.notEqual(b.path, a.path);
    const files = await tree(root);
    assert.equal(files.length, 2);
    for (const f of files) assert.match(f, /^k8ssandra\/cass-operator\/main\/runs\/pr-7\/100-1-[0-9a-f]{12}\.json$/);
    const listed = await s.listRunRecords("k8ssandra/cass-operator", 7);
    assert.deepEqual(
      listed.map((r) => r.run.result.summary),
      ["x", "attempt 2"],
    );
  });
});

test("records list per repository, across PRs, oldest first; other files are ignored", async () => {
  await withStore(async (s, root) => {
    await s.putRunRecord(record({ pr: 9, runId: "300-1", startedAt: "2026-11-22T10:00:00Z" }));
    await s.putRunRecord(record({ pr: 7, runId: "200-1", startedAt: "2026-11-21T10:00:00Z" }));
    await s.putRunRecord(record({ repo: "k8ssandra/other", pr: 7, runId: "100-1" }));
    await writeFile(join(root, "k8ssandra/cass-operator/main/runs/pr-7/README.md"), "notes");
    await mkdir(join(root, "k8ssandra/cass-operator/main/runs/drafts"));
    const all = await s.listRunRecords("k8ssandra/cass-operator");
    assert.deepEqual(
      all.map((r) => r.run.runId),
      ["200-1", "300-1"],
    );
    assert.deepEqual(await s.listRunRecords("k8ssandra/none"), []);
  });
});

test("saved scripts are stored next to their record", async () => {
  await withStore(async (s) => {
    const scripts: SavedScripts = { schemaVersion: 1, scripts: [], droppedScripts: 0 };
    const r = await s.putRunRecord(record(), scripts);
    const text = await readFile(r.path.replace(/\.json$/, ".scripts.json"), "utf8");
    assert.deepEqual(JSON.parse(text), scripts);
    assert.equal((await s.putRunRecord(record(), scripts)).changed, false);
  });
});

test("names that would leave the store are refused", async () => {
  await withStore(async (s) => {
    for (const repo of ["../x", "o/..", "o/.", "o/r/x", "o", "/o/r", "o/r\n"]) {
      await assert.rejects(s.putRunRecord(record({ repo })), StoreError, repo);
    }
    await assert.rejects(s.putRunRecord(record({ runId: "../../x" })), StoreError);
    await assert.rejects(s.getOutcomes("o/r", 0), StoreError);
    await assert.rejects(s.getOutcomes("o/r", 1.5), StoreError);
  });
});

test("an invalid record is refused, and a corrupt stored file fails loudly", async () => {
  await withStore(async (s) => {
    const bad = record() as unknown as Record<string, unknown>;
    delete bad.findings;
    await assert.rejects(s.putRunRecord(bad as unknown as RunRecord), /not a valid run record/);
    const { path } = await s.putRunRecord(record());
    await writeFile(path, "{\"tool\":\"review-bot\"}");
    await assert.rejects(s.listRunRecords("k8ssandra/cass-operator"), /not a valid run record/);
  });
});

test("outcomes: replaced per PR, unchanged content writes nothing whatever generatedAt says", async () => {
  await withStore(async (s) => {
    const o = prOutcomes({ repo: "o/r", prNumber: 3, toolVersion: "0.0.0", generatedAt: "2026-11-20T10:00:00Z", findings: [] });
    const first = await s.putOutcomes(o);
    assert.equal(first.changed, true);
    assert.equal((await s.putOutcomes({ ...o, generatedAt: "2026-11-21T10:00:00Z" })).changed, false);
    assert.equal((await s.getOutcomes("o/r", 3))!.generatedAt, "2026-11-20T10:00:00Z");
    const changed = { ...o, toolVersion: "0.0.1", generatedAt: "2026-11-22T10:00:00Z" };
    assert.equal((await s.putOutcomes(changed)).changed, true);
    assert.deepEqual(await s.getOutcomes("o/r", 3), changed);
    await s.putOutcomes({ ...o, prNumber: 12 });
    assert.deepEqual(await s.listOutcomePrs("o/r"), [3, 12]);
    assert.equal(await s.getOutcomes("o/r", 4), undefined);
  });
});

test("PR metrics: replaced per PR, unchanged content writes nothing whatever generatedAt says, invalid refused", async () => {
  await withStore(async (s, root) => {
    const m = prMetrics({
      repo: "o/r",
      prNumber: 3,
      toolVersion: "0.0.0",
      generatedAt: "2026-11-20T10:00:00Z",
      records: [record({ repo: "o/r", pr: 3 })],
      outcomes: [],
      threads: [],
      timeline: { author: "a", state: "open", createdAt: "2026-11-20T09:00:00Z", isDraft: false, events: [] },
    });
    assert.equal((await s.putPrMetrics(m)).changed, true);
    assert.equal((await s.putPrMetrics({ ...m, generatedAt: "2026-11-21T10:00:00Z" })).changed, false);
    assert.deepEqual(await s.getPrMetrics("o/r", 3), m);
    assert.equal((await s.putPrMetrics({ ...m, rounds: 1 })).changed, true);
    await s.putPrMetrics({ ...m, prNumber: 12 });
    assert.deepEqual(await s.listPrMetricsPrs("o/r"), [3, 12]);
    assert.ok((await tree(root)).includes("o/r/main/metrics/pr-3.json"));
    await assert.rejects(s.putPrMetrics({ ...m, rounds: -1 }), StoreError);
  });
});

test("harvest state round-trips, writes only on change, and is validated", async () => {
  await withStore(async (s) => {
    assert.equal(await s.getHarvestState("o/r"), undefined);
    const st = { schemaVersion: 1 as const, artifactsSince: "2026-11-20T10:00:00Z", openPrs: [3, 7] };
    assert.equal((await s.putHarvestState("o/r", st)).changed, true);
    assert.equal((await s.putHarvestState("o/r", st)).changed, false);
    assert.deepEqual(await s.getHarvestState("o/r"), st);
    await assert.rejects(s.putHarvestState("o/r", { ...st, artifactsSince: "yesterday" }), /not a valid harvest state/);
  });
});

test("each reviewer has its own part of the store; names are checked", async () => {
  await withStore(async (s, root) => {
    const security = new DirectoryStore(root, "security");
    await s.putOutcomes(prOutcomes({ repo: "o/r", prNumber: 3, toolVersion: "0.0.0", generatedAt: "2026-11-20T10:00:00Z", findings: [] }));
    assert.deepEqual(await security.listOutcomePrs("o/r"), []);
    for (const bad of ["", "..", "a/b", "-x", "x".repeat(42)]) assert.throws(() => new DirectoryStore(root, bad), StoreError, bad);
  });
});

test("listRepos: the repositories with this reviewer's data, sorted; other files at the root are ignored", async () => {
  await withStore(async (s, root) => {
    assert.deepEqual(await s.listRepos(), []);
    await writeFile(join(root, "README"), "reports\n");
    await mkdir(join(root, ".git"), { recursive: true });
    await s.putOutcomes(prOutcomes({ repo: "z/b", prNumber: 1, toolVersion: "0.0.0", generatedAt: "2026-11-20T10:00:00Z", findings: [] }));
    await s.putHarvestState("a/c", { schemaVersion: 1, openPrs: [] });
    await new DirectoryStore(root, "security").putHarvestState("m/x", { schemaVersion: 1, openPrs: [] });
    assert.deepEqual(await s.listRepos(), ["a/c", "z/b"]);
  });
});

test("learn proposals (R-5): one file per cluster id, idempotent, checked; ids that are not 12 hex are refused", async () => {
  const { PROPOSAL_SCHEMA_VERSION } = await import("../core/index.ts");
  const p = {
    tool: "review-bot" as const,
    toolVersion: "0.0.0",
    repo: "o/r",
    generatedAt: "2026-11-30T00:00:00.000Z",
    kind: "learn-proposal" as const,
    schemaVersion: PROPOSAL_SCHEMA_VERSION as 1,
    name: "main",
    id: "0123456789ab",
    action: "dont-flag" as const,
    cluster: { kind: "outcomes" as const, pattern: "pkg/**/*.go", prs: [1, 2, 3], findings: [], missed: [] },
    reviewMd: { sha256: "a".repeat(64) },
    status: "declined" as const,
    learner: { model: "scripted/learner", servedModels: [], costUsd: 0, usageComplete: true, outcome: "ok" },
  };
  await withStore(async (s, root) => {
    assert.equal((await s.putProposal(p)).changed, true);
    assert.equal((await s.putProposal(p)).changed, false);
    assert.deepEqual(await s.listProposals("o/r"), [p]);
    assert.deepEqual(await s.getProposal("o/r", p.id), p);
    assert.equal(await s.getProposal("o/r", "ba9876543210"), undefined);
    assert.ok((await readdir(join(root, "o", "r", "main", "learn", "proposals"))).includes(`${p.id}.json`));
    await assert.rejects(s.putProposal({ ...p, id: "../../x" }), StoreError);
    await assert.rejects(s.getProposal("o/r", "../x"), /invalid proposal id/);
    await assert.rejects(s.putProposal({ ...p, status: "merged" as never }), /not a valid proposal/);
    await writeFile(join(root, "o", "r", "main", "learn", "proposals", "ba9876543210.json"), "{}");
    await assert.rejects(s.listProposals("o/r"), /not a valid proposal/);
  });
});
