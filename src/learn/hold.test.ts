/**
 * Do the scripts hold (R-6 step 3) on a local history, with pi's replay of
 * the saved source and no model: a detector that reports the flagged lines
 * and not the fixed ones holds; others do not.
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Value } from "typebox/value";
import { judgeFixture, LearnChecks, parseHits, renderLearnChecksMarkdown, type CheckFixture } from "../core/index.ts";
import { requireExplicitBareRepository } from "../core/git-env.ts";
import { DirectoryStore } from "../store/index.ts";
import { runLearnCommand } from "../cli/learn.ts";
import { fillCheckStore, makeCheckRepo } from "./checks-testing.ts";

const work = realpathSync(mkdtempSync(join(tmpdir(), "learn-hold-")));
const saved = { ...process.env };
requireExplicitBareRepository(process.env);
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(work, { recursive: true, force: true });
});
let n = 0;

async function checks(o: { fixedStillMatches?: boolean; source?: string; replayer?: NonNullable<Parameters<typeof runLearnCommand>[2]>["replayer"] } = {}): Promise<LearnChecks> {
  const dir = join(work, `t${n++}`);
  const repo = makeCheckRepo(dir, o.fixedStillMatches === undefined ? {} : { fixedStillMatches: o.fixedStillMatches });
  const store = new DirectoryStore(join(dir, "store"), "main");
  await fillCheckStore(store, repo, o.source === undefined ? {} : { source: o.source });
  const out: string[] = [];
  const err: string[] = [];
  const code = await runLearnCommand(
    ["checks", "--store", join(dir, "store"), "--repo", "o/r", "--repo-dir", repo.repoDir, "--work", join(dir, "w"), "--replay", "--format", "json"],
    { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) },
    { env: {}, ...(o.replayer === undefined ? {} : { replayer: o.replayer }) },
  );
  assert.equal(code, 0, err.join(""));
  const r = JSON.parse(out.join("")) as LearnChecks;
  assert.ok(Value.Check(LearnChecks, r), JSON.stringify([...Value.Errors(LearnChecks, r)].slice(0, 3)));
  return r;
}

test("hits: pi's grep lines; context lines and notices are not hits", () => {
  assert.deepEqual(parseHits("pkg/a/a.go:5: x.items[k] = v\npkg/a/a.go-6- }\nNo matches found\n[3 matches limit reached]"), [{ path: "pkg/a/a.go", line: 5, text: "x.items[k] = v" }]);
  const f: CheckFixture = { prNumber: 1, fingerprint: "f", path: "pkg/a/a.go", startLine: 5, endLine: 5, flagged: { runId: "r", sha: "a".repeat(40), lines: ["  x.items[k] = v"] }, fixed: { runId: "s", sha: "b".repeat(40), exists: true } };
  assert.deepEqual(judgeFixture(f, parseHits("a/a.go:5: x"), parseHits("pkg/a/a.go:9: other.items[j] = 1")), { mustFlag: true, mustNotFlag: true });
  assert.deepEqual(judgeFixture(f, parseHits("pkg/a/a.go:4: x"), parseHits("pkg/a/a.go:12:   x.items[k]   = v")), { mustFlag: false, mustNotFlag: false });
  assert.deepEqual(judgeFixture({ ...f, fixed: { runId: "s", sha: "b".repeat(40), exists: false } }, [], undefined), { mustFlag: false, mustNotFlag: true });
  const { fixed: _f, ...noFix } = f;
  assert.deepEqual(judgeFixture(noFix, [], undefined), { mustFlag: false });
});

test("a grep detector that reports the flagged lines and not the fixed ones holds (pi replay, no model)", async () => {
  const r = await checks();
  const [h] = r.repos[0]!.candidates[0]!.holds!;
  assert.equal(h!.holds, true, h!.reason);
  assert.equal(h!.scripts.length, 3, "one source saved in three runs is replayed once per tree");
  assert.deepEqual(h!.cases.map((c) => [c.prNumber, c.mustFlag, c.mustNotFlag]), [[1, true, true], [2, true, true], [3, true, true]]);
  assert.match(renderLearnChecksMarkdown(r), /\*\*holds\*\*; flags 3 of 3 must-flag case\(s\), passes 3 of 3 must-not-flag/);
});

test("it does not hold when it still reports the fixed code, or misses the flagged lines", async () => {
  const stays = (await checks({ fixedStillMatches: true })).repos[0]!.candidates[0]!.holds![0]!;
  assert.equal(stays.holds, false);
  assert.equal(stays.reason, "it still reports the fixed code");
  const misses = (await checks({ source: `return await tools.grep({ pattern: "nothing like this", path: "pkg" });` })).repos[0]!.candidates[0]!.holds![0]!;
  assert.equal(misses.holds, false);
  assert.equal(misses.reason, "it misses a flagged line");
});

test("a one-off script is not replayed; a replay error is the reason", async () => {
  let calls = 0;
  const r = await checks({ source: `return await tools.read({ path: "pkg/a/a.go" });`, replayer: async () => async () => (calls++, { output: "" }) });
  assert.deepEqual(r.repos[0]!.candidates[0]!.holds, []);
  assert.equal(calls, 0);
  const failing = await checks({ replayer: async () => async () => ({ error: "the script gave no result (timeout)" }) });
  assert.equal(failing.repos[0]!.candidates[0]!.holds![0]!.reason, "the script gave no result (timeout)");
});
