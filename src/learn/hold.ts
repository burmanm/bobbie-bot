/**
 * Do the scripts hold (R-6 step 3; R-6 item 1, L-5 step 2): each distinct
 * detector source behind a check candidate is replayed without a model on
 * the tree of every must-flag case and of its must-not-flag case, and its
 * grep hits are judged (src/core/check-fixtures.ts).
 *
 * The replay is pi's (src/agent/replay-script.ts): the saved source runs as
 * a `codemode` call in an ordinary step with only `grep`, `find` and `ls`
 * over the tree, read-only, under the same guard and limits as a review.
 * It is model-written code that read PR content: it runs only here, in a
 * process with no GitHub token and no model key (C-3, C-4), never in the
 * learn workflow.
 */
import { createHash } from "node:crypto";
import type { CheckCandidate, CheckFixture, SavedScript, ScriptHold } from "../core/index.ts";
import { judgeFixture, parseHits } from "../core/index.ts";
import type { TreeCache } from "./trees.ts";

/** Run one saved script on a tree; its output, or why it gave none. */
export type Replayer = (script: SavedScript, earlier: readonly SavedScript[], root: string) => Promise<{ output?: string; error?: string }>;

/** pi's replay: no model, only the search tools, a minute per script. */
export async function piReplayer(): Promise<Replayer> {
  const { replaySavedScript, ReplayRefused } = await import("../agent/index.ts");
  return async (script, earlier, root) => {
    try {
      const r = await replaySavedScript({
        script,
        earlier,
        step: { roots: { head: root }, readTools: ["grep", "find", "ls"], outputTools: [], limits: { timeoutMs: 60_000, maxTurns: earlier.length + 3 } },
      });
      if (r.output === undefined || r.isError === true) return { error: `the script ${r.output === undefined ? "gave no result" : "failed"} (${r.step.outcome})` };
      return { output: r.output };
    } catch (e) {
      if (e instanceof ReplayRefused) return { error: e.message };
      throw e;
    }
  };
}

export interface HoldOptions {
  candidate: CheckCandidate;
  fixtures: readonly CheckFixture[];
  /** `${runId}\n${scriptId}` → the script and the earlier scripts of its step. */
  scripts: ReadonlyMap<string, { script: SavedScript; earlier: SavedScript[] }>;
  trees: TreeCache;
  replay: Replayer;
}

const sha256 = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

export async function holdScripts(o: HoldOptions): Promise<ScriptHold[]> {
  const groups = new Map<string, Array<{ runId: string; scriptId: string }>>();
  const first = new Map<string, { script: SavedScript; earlier: SavedScript[] }>();
  for (const s of o.candidate.scripts.filter((x) => x.class === "detector")) {
    const saved = o.scripts.get(`${s.runId}\n${s.scriptId}`);
    if (saved === undefined) continue;
    const key = sha256(saved.script.source);
    groups.set(key, [...(groups.get(key) ?? []), { runId: s.runId, scriptId: s.scriptId }]);
    if (!first.has(key)) first.set(key, saved);
  }
  const cases = o.fixtures.filter((f) => (f.flagged.lines ?? []).length > 0);
  const out: ScriptHold[] = [];
  for (const [key, scripts] of groups) {
    const { script, earlier } = first.get(key)!;
    const outputs = new Map<string, { output?: string; error?: string }>();
    const run = async (sha: string) => {
      if (!outputs.has(sha)) outputs.set(sha, await o.replay(script, earlier, await o.trees.tree(sha)));
      return outputs.get(sha)!;
    };
    const hold: ScriptHold = { scripts, sourceSha256: key, holds: false, reason: "", cases: [] };
    let error: string | undefined;
    for (const f of cases) {
      const flagged = await run(f.flagged.sha);
      const fixed = f.fixed === undefined || f.fixed.exists === false ? undefined : await run(f.fixed.sha);
      error ??= flagged.error ?? fixed?.error;
      const j = judgeFixture(f, parseHits(flagged.output ?? ""), fixed === undefined ? undefined : parseHits(fixed.output ?? ""));
      hold.cases.push({ prNumber: f.prNumber, path: f.path, mustFlag: j.mustFlag, ...(j.mustNotFlag === undefined ? {} : { mustNotFlag: j.mustNotFlag }) });
    }
    const negatives = hold.cases.filter((c) => c.mustNotFlag !== undefined);
    if (error !== undefined) hold.reason = error;
    else if (hold.cases.length === 0) hold.reason = "no must-flag case to replay on";
    else if (hold.cases.some((c) => !c.mustFlag)) hold.reason = "it misses a flagged line";
    else if (negatives.length === 0) hold.reason = "no must-not-flag case: it cannot be shown to fail";
    else if (negatives.some((c) => !c.mustNotFlag)) hold.reason = "it still reports the fixed code";
    else {
      hold.holds = true;
      hold.reason = "it reports every flagged line and none of the fixed ones";
    }
    out.push(hold);
  }
  return out;
}

/** Saved scripts by run and id, each with its step's earlier scripts (for `load()`). */
export function scriptIndex(runs: ReadonlyArray<{ record: { run: { runId: string } }; scripts?: { scripts: SavedScript[] } }>): Map<string, { script: SavedScript; earlier: SavedScript[] }> {
  const out = new Map<string, { script: SavedScript; earlier: SavedScript[] }>();
  for (const r of runs) {
    for (const [i, s] of (r.scripts?.scripts ?? []).entries()) {
      out.set(`${r.record.run.runId}\n${s.id}`, { script: s, earlier: r.scripts!.scripts.slice(0, i).filter((e) => e.step === s.step) });
    }
  }
  return out;
}
