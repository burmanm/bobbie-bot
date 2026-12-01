/**
 * Fixtures from history (R-6 step 2; L-5 step 2): "the flagged snippets are
 * must-flag cases; the fixed versions from the same PRs are must-not-flag
 * cases". Pure: the plan says which tree and file each case is; the caller
 * reads them (src/learn/check-fixtures.ts).
 *
 * - **Must-flag**: the finding's anchor (path and lines) at the head the
 *   run reviewed.
 * - **Must-not-flag**: the same file at the PR's next reviewed head, the
 *   newest run of the PR that started after the flagging run on another
 *   head. The store keeps no merge commit, so a fix made after the bot's
 *   last review has no must-not-flag case; the plan says so.
 *
 * A check holds on a must-flag case when it reports a line in the anchor's
 * range, and on a must-not-flag case when it reports no line whose text is
 * one of the flagged lines (the flagged code is gone or no longer matches).
 */
import { Type, type Static } from "typebox";
import type { ClusterFinding } from "./learn.ts";
import type { RunRecord } from "./run-record.ts";

/** Flagged lines kept per case, for the check's test and the PR. */
export const MAX_FLAGGED_LINES = 20;

export const CheckFixture = Type.Object(
  {
    prNumber: Type.Integer({ minimum: 1 }),
    fingerprint: Type.String(),
    path: Type.String(),
    startLine: Type.Integer({ minimum: 1 }),
    endLine: Type.Integer({ minimum: 1 }),
    flagged: Type.Object(
      {
        runId: Type.String(),
        sha: Type.String(),
        /** The anchor's lines at that head; absent until read, empty when the file was not there. */
        lines: Type.Optional(Type.Array(Type.String())),
      },
      { additionalProperties: false },
    ),
    fixed: Type.Optional(
      Type.Object(
        {
          runId: Type.String(),
          sha: Type.String(),
          /** The file still exists at that head; absent until read. */
          exists: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    /** Why there is no must-not-flag case, or why the case cannot be used. */
    missing: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type CheckFixture = Static<typeof CheckFixture>;

const SHA_RE = /^[0-9a-f]{40}$/;
const byStart = (a: RunRecord, b: RunRecord) => (a.run.startedAt < b.run.startedAt ? -1 : a.run.startedAt > b.run.startedAt ? 1 : 0);

/** The cases of a check candidate's counted findings. */
export function planFixtures(findings: readonly ClusterFinding[], records: readonly RunRecord[]): CheckFixture[] {
  const byRun = new Map(records.map((r) => [r.run.runId, r]));
  const out: CheckFixture[] = [];
  for (const f of findings.filter((x) => x.counted)) {
    const run = byRun.get(f.runId);
    const fx: CheckFixture = {
      prNumber: f.prNumber,
      fingerprint: f.fingerprint,
      path: f.path,
      startLine: f.startLine,
      endLine: f.endLine,
      flagged: { runId: f.runId, sha: run?.run.headSha ?? "" },
    };
    if (run === undefined || !SHA_RE.test(run.run.headSha)) {
      fx.missing = "the run that flagged it is not in the store";
      out.push(fx);
      continue;
    }
    const later = records
      .filter((r) => r.run.prNumber === f.prNumber && r.run.startedAt > run.run.startedAt && r.run.headSha !== run.run.headSha && SHA_RE.test(r.run.headSha))
      .sort(byStart)
      .at(-1);
    if (later === undefined) fx.missing = "no later reviewed head of the PR: the fix came after the bot's last review";
    else fx.fixed = { runId: later.run.runId, sha: later.run.headSha };
    out.push(fx);
  }
  return out;
}

/** Normalised text of a line, as a check's hit is compared with a flagged line. */
export const lineKey = (s: string) => s.trim().replace(/\s+/g, " ");
