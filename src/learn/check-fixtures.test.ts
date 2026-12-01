/** Fixtures from history (R-6 step 2; L-5 step 2) from a local git repository with the flagged and fixed heads. */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Value } from "typebox/value";
import { buildLearnReport, CheckFixture, LearnChecks, planFixtures } from "../core/index.ts";
import { requireExplicitBareRepository } from "../core/git-env.ts";
import { GitArchiveSnapshots } from "../platform/index.ts";
import { DirectoryStore } from "../store/index.ts";
import { runLearnCommand } from "../cli/learn.ts";
import { FLAGGED_LINE, fillCheckStore, makeCheckRepo } from "./checks-testing.ts";
import { readFixtures, TreeCache } from "./trees.ts";
import { readRepo } from "../cli/learn.ts";

const work = realpathSync(mkdtempSync(join(tmpdir(), "learn-fixtures-")));
const saved = { ...process.env };
requireExplicitBareRepository(process.env);
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(work, { recursive: true, force: true });
});

const repo = makeCheckRepo(work);
const store = new DirectoryStore(join(work, "store"), "main");
await fillCheckStore(store, repo);

test("must-flag: the flagged lines at the reviewed head; must-not-flag: the file at the PR's next reviewed head", async () => {
  const learn = buildLearnReport({ name: "main", toolVersion: "0", repos: [await readRepo(store, "o/r")] });
  const cluster = learn.repos[0]!.clusters.find((c) => c.action === "check-candidate")!;
  assert.ok(cluster, JSON.stringify(learn.repos[0]!.clusters.map((c) => c.action)));
  const plan = planFixtures(cluster.listed, await store.listRunRecords("o/r"));
  assert.equal(plan.length, 3);
  const trees = new TreeCache(new GitArchiveSnapshots(repo.repoDir), join(work, "trees"));
  const fixtures = await readFixtures(plan, trees);
  for (const f of fixtures) assert.ok(Value.Check(CheckFixture, f));
  const one = fixtures.find((f) => f.prNumber === 1)!;
  assert.deepEqual(one.flagged, { runId: "run-1-1", sha: repo.heads[0]!.flagged, lines: ["func (s *S) Put(key string, v int) { s.items[key] = v }"] });
  assert.deepEqual(one.fixed, { runId: "run-1-2", sha: repo.heads[0]!.fixed, exists: true });
  assert.equal(one.startLine, FLAGGED_LINE);
  assert.equal(one.missing, undefined);
});

test("a finding with no later reviewed head has no must-not-flag case; a path outside the tree is not read", async () => {
  const records = (await store.listRunRecords("o/r")).filter((r) => r.run.runId !== "run-2-2");
  const finding = { prNumber: 2, commentId: "1", runId: "run-2-1", fingerprint: "2".repeat(64), path: repo.heads[1]!.path, startLine: 5, endLine: 5, tag: "important" as const, mechanizable: true, counted: true };
  const [noFix] = planFixtures([finding], records);
  assert.match(noFix!.missing!, /no later reviewed head/);
  const trees = new TreeCache(new GitArchiveSnapshots(repo.repoDir), join(work, "trees2"));
  const [read] = await readFixtures([noFix!], trees);
  assert.deepEqual(read!.flagged.lines, ["func (s *S) Put(key string, v int) { s.items[key] = v }"], "the must-flag case is still read");
  const [escape] = await readFixtures(planFixtures([{ ...finding, path: "../../etc/passwd" }], await store.listRunRecords("o/r")), trees);
  assert.deepEqual(escape!.flagged.lines, []);
  assert.match(escape!.missing!, /not in the flagged head/);
  const [gone] = planFixtures([{ ...finding, runId: "nope" }], records);
  assert.match(gone!.missing!, /not in the store/);
});

test("learn checks --repo-dir: fixtures in the JSON and the Markdown", async () => {
  const out: string[] = [];
  const err: string[] = [];
  const io = { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) };
  assert.equal(await runLearnCommand(["checks", "--store", join(work, "store"), "--repo", "o/r", "--repo-dir", repo.repoDir, "--work", join(work, "w"), "--format", "json"], io, { env: {} }), 0, err.join(""));
  const r = JSON.parse(out.join("")) as LearnChecks;
  assert.ok(Value.Check(LearnChecks, r), JSON.stringify([...Value.Errors(LearnChecks, r)].slice(0, 3)));
  assert.equal(r.repos[0]!.candidates[0]!.fixtures!.filter((f) => f.missing === undefined).length, 3);
  const md: string[] = [];
  assert.equal(await runLearnCommand(["checks", "--store", join(work, "store"), "--repo-dir", `o/r=${repo.repoDir}`, "--work", join(work, "w")], { stdout: (t) => void md.push(t), stderr: () => {} }, { env: {} }), 0);
  assert.match(md.join(""), /Fixtures from history \(L-5 step 2\): 3 must-flag case\(s\) with a must-not-flag case of 3/);
});
