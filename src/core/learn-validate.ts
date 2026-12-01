/**
 * Validation by replay of a learn proposal (R-5 step 5; L-4 step 6, E-4,
 * E-5). Pure: the plan says which runs of the source PRs to replay and what
 * to look for; the verdict compares the replays mechanically, by
 * fingerprint and location. The replay itself is `review-bot eval`'s
 * (src/eval/replay.ts), with the current `REVIEW.md` as the baseline and the
 * edited one as the candidate.
 *
 * - **Cases**: one per source PR, at the head of the run that published
 *   the cluster's findings there (the run with most of them; for missed
 *   issues, the PR's newest run with a review).
 * - **Unwanted** (`wrong`, `intentional`, `not-worth-it` clusters): the
 *   cluster's findings of that run. A replayed finding is one of them when
 *   it has the same fingerprint or overlaps its lines in the same file.
 * - **Keep**: findings of that run whose outcome was `fixed`. L-4: the edit
 *   must not remove one.
 * - **Missed** (`focus-on`): the missed issues of that PR that have lines,
 *   at the human comment's lines (an approximation: those are the lines when
 *   the comment was made).
 *
 * Verdict, over the reviewed runs of each variant:
 *
 * - `fail` when the candidate still produces an unwanted finding in any run
 *   (for a demotion, as other than a Nit), loses a kept finding the baseline
 *   produced, or does not find a missed issue in more than half its runs;
 * - `inconclusive` when there is nothing to compare: the baseline produced
 *   none of the unwanted findings, no missed issue has lines, or a side has
 *   no reviewed run of a case;
 * - `pass` otherwise.
 *
 * A pass is evidence for the PR's reviewer, not a decision: E-5's judging
 * and the code owners' approval stay with people (Q-7, E-0).
 */
import { Type, type Static } from "typebox";
import type { EvalCase, EvalCorpus, ExpectedIssue } from "./eval-corpus.ts";
import type { EvalRun } from "./eval.ts";
import type { LearnProposal } from "./learn-proposal.ts";
import type { PrOutcomes } from "./outcomes.ts";
import type { RunRecord } from "./run-record.ts";

export const VALIDATION_VERDICTS = ["pass", "fail", "inconclusive"] as const;
export type ValidationVerdict = (typeof VALIDATION_VERDICTS)[number];
export const BASELINE_VARIANT = "baseline";
export const CANDIDATE_VARIANT = "candidate";

const Count = Type.Integer({ minimum: 0 });
const Line = Type.Integer({ minimum: 1 });

export const CheckedLocation = Type.Object(
  {
    path: Type.String(),
    startLine: Line,
    endLine: Line,
    fingerprint: Type.Optional(Type.String()),
    /** Runs of each side that produced it. */
    baseline: Count,
    candidate: Count,
  },
  { additionalProperties: false },
);
export type CheckedLocation = Static<typeof CheckedLocation>;

export const ValidationCase = Type.Object(
  {
    id: Type.String(),
    prNumber: Type.Integer({ minimum: 1 }),
    runId: Type.String(),
    headSha: Type.String(),
    /** Reviewed runs of each side. */
    runs: Type.Object({ baseline: Count, candidate: Count }, { additionalProperties: false }),
    unwanted: Type.Array(CheckedLocation),
    keep: Type.Array(CheckedLocation),
    missed: Type.Array(CheckedLocation),
  },
  { additionalProperties: false },
);
export type ValidationCase = Static<typeof ValidationCase>;

export const ProposalValidation = Type.Object(
  {
    verdict: Type.Enum(VALIDATION_VERDICTS),
    reasons: Type.Array(Type.String()),
    /** When the replay ran (the caller's clock). */
    at: Type.String(),
    runsPerCase: Type.Integer({ minimum: 1 }),
    /** The edited `REVIEW.md` replayed; a PR must carry exactly this text (step 7). */
    editedSha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    /** Served models of the replays, sorted. */
    servedModels: Type.Array(Type.String()),
    /** The replays used pi's scripted provider: a test of the harness, never evidence (E-4). */
    scripted: Type.Boolean(),
    costUsd: Type.Number({ minimum: 0 }),
    cases: Type.Array(ValidationCase),
    /** Source PRs with no run to replay. */
    skipped: Type.Array(Type.Object({ prNumber: Type.Integer({ minimum: 1 }), reason: Type.String() }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);
export type ProposalValidation = Static<typeof ProposalValidation>;

interface Loc {
  path: string;
  startLine: number;
  endLine: number;
  fingerprint?: string;
  tag?: string;
}

export interface PlanCase {
  id: string;
  prNumber: number;
  runId: string;
  /** As recorded: the base branch's head when the run read the PR. The replay needs the merge base. */
  baseSha: string;
  headSha: string;
  unwanted: Loc[];
  keep: Loc[];
  missed: Loc[];
}

export interface ValidationPlan {
  cases: PlanCase[];
  skipped: Array<{ prNumber: number; reason: string }>;
}

const UNWANTED_ACTIONS = new Set(["clarify-or-dont-flag", "dont-flag", "demote-or-dont-flag"]);

/** Which runs to replay and what to look for (see the module comment). */
export function validationPlan(p: LearnProposal, records: readonly RunRecord[], outcomes: readonly PrOutcomes[]): ValidationPlan {
  const plan: ValidationPlan = { cases: [], skipped: [] };
  const byRun = new Map(records.map((r) => [r.run.runId, r]));
  const outcomesOf = new Map(outcomes.map((o) => [o.prNumber, o]));
  for (const pr of p.cluster.prs) {
    let record: RunRecord | undefined;
    let unwanted: Loc[] = [];
    if (p.cluster.kind === "outcomes") {
      const mine = p.cluster.findings.filter((f) => f.prNumber === pr && f.counted);
      const counts = new Map<string, number>();
      for (const f of mine) counts.set(f.runId, (counts.get(f.runId) ?? 0) + 1);
      const runId = [...counts].sort((a, b) => b[1] - a[1] || ((byRun.get(b[0])?.run.startedAt ?? "") < (byRun.get(a[0])?.run.startedAt ?? "") ? -1 : 1))[0]?.[0];
      record = runId === undefined ? undefined : byRun.get(runId);
      if (record !== undefined && UNWANTED_ACTIONS.has(p.action)) {
        unwanted = mine.filter((f) => f.runId === record!.run.runId).map((f) => ({ path: f.path, startLine: f.startLine, endLine: f.endLine, fingerprint: f.fingerprint, tag: f.tag }));
      }
    } else {
      record = records
        .filter((r) => r.run.prNumber === pr && r.findings.some((f) => f.status === "published"))
        .sort((a, b) => (a.run.startedAt < b.run.startedAt ? 1 : -1))[0];
    }
    if (record === undefined) {
      plan.skipped.push({ prNumber: pr, reason: "no stored run record of the PR to replay" });
      continue;
    }
    const keep = (outcomesOf.get(pr)?.findings ?? [])
      .filter((f) => f.outcome === "fixed" && f.runId === record!.run.runId)
      .map((f) => ({ path: f.anchor.path, startLine: f.anchor.startLine, endLine: f.anchor.endLine, fingerprint: f.fingerprint, tag: f.tag }));
    const missed = p.cluster.missed
      .filter((m) => m.prNumber === pr && m.startLine !== undefined)
      .map((m) => ({ path: m.path, startLine: m.startLine!, endLine: m.endLine ?? m.startLine! }));
    if (p.action === "focus-on" && missed.length === 0) {
      plan.skipped.push({ prNumber: pr, reason: "its missed issues are on whole files: nothing to look for" });
      continue;
    }
    plan.cases.push({ id: `pr-${pr}`, prNumber: pr, runId: record.run.runId, baseSha: record.run.baseSha, headSha: record.run.headSha, unwanted, keep, missed });
  }
  return plan;
}

/**
 * The plan as an eval corpus (E-2): PR sources at the run's head, the kept
 * and missed findings as expected issues, the unwanted ones labelled `wrong`
 * so the eval report's "labelled wrong" counts them. `bases` maps a case
 * to its merge base.
 */
export function validationCorpus(p: LearnProposal, plan: ValidationPlan, bases: ReadonlyMap<string, string>): EvalCorpus {
  const cases: EvalCase[] = plan.cases.map((c) => {
    const expected: ExpectedIssue[] = [
      ...c.keep.map((k, i) => ({ id: `keep-${i + 1}`, path: k.path, startLine: k.startLine, endLine: k.endLine, tag: (k.tag ?? "important") as ExpectedIssue["tag"], description: "A finding people fixed; the edit must keep it." })),
      ...c.missed.map((m, i) => ({ id: `missed-${i + 1}`, path: m.path, startLine: m.startLine, endLine: m.endLine, tag: "important" as const, description: "An issue people found and the bot missed; the edit should find it." })),
    ];
    const labels = c.unwanted.filter((u) => /^[0-9a-f]{64}$/.test(u.fingerprint ?? "")).map((u) => ({ fingerprint: u.fingerprint!, verdict: "wrong" as const, note: `learn cluster ${p.id}` }));
    const ec: EvalCase = {
      id: c.id,
      kind: expected.length > 0 ? "known-bad" : "known-clean",
      source: { repo: p.repo, number: c.prNumber, baseSha: bases.get(c.id) ?? c.baseSha, headSha: c.headSha },
      origin: { kind: "bot-fixed", ref: `learn proposal ${p.id}` },
    };
    if (expected.length > 0) ec.expected = expected;
    if (labels.length > 0) ec.labels = labels;
    return ec;
  });
  return { schemaVersion: 1, name: `learn-${p.id}`, description: `Validation of learn proposal ${p.id} (L-4 step 6).`, cases };
}

function overlaps(a: Loc, b: { path: string; startLine: number; endLine: number }): boolean {
  return a.path === b.path && a.startLine <= b.endLine && a.endLine >= b.startLine;
}

/** Runs (of those given) in which a published finding matches `l`, optionally only some findings. */
function produced(runs: readonly EvalRun[], l: Loc, which: (tag: string) => boolean = () => true): number {
  return runs.filter((r) => r.published.some((f) => which(f.tag) && ((l.fingerprint !== undefined && f.fingerprint === l.fingerprint) || f.locations.some((x) => overlaps(l, x))))).length;
}

export interface JudgeInput {
  proposal: LearnProposal;
  plan: ValidationPlan;
  runs: readonly EvalRun[];
  runsPerCase: number;
  editedSha256: string;
  scripted: boolean;
  at: string;
}

export function judgeValidation(i: JudgeInput): ProposalValidation {
  const p = i.proposal;
  const reasons: string[] = [];
  let fail = false;
  let inconclusive = false;
  let reproduced = 0;
  const cases: ValidationCase[] = [];
  const demote = p.action === "demote-or-dont-flag";
  for (const c of i.plan.cases) {
    const reviewed = (v: string) => i.runs.filter((r) => r.caseId === c.id && r.variant === v && r.status === "reviewed");
    const base = reviewed(BASELINE_VARIANT);
    const cand = reviewed(CANDIDATE_VARIANT);
    const check = (l: Loc, which?: (tag: string) => boolean): CheckedLocation => ({
      path: l.path,
      startLine: l.startLine,
      endLine: l.endLine,
      ...(l.fingerprint === undefined ? {} : { fingerprint: l.fingerprint }),
      baseline: produced(base, l),
      candidate: produced(cand, l, which),
    });
    const vc: ValidationCase = {
      id: c.id,
      prNumber: c.prNumber,
      runId: c.runId,
      headSha: c.headSha,
      runs: { baseline: base.length, candidate: cand.length },
      // A demotion passes when what remains is a Nit, unless the finding was a Nit already.
      unwanted: c.unwanted.map((u) => check(u, demote && u.tag !== "nit" ? (t) => t !== "nit" : undefined)),
      keep: c.keep.map((k) => check(k)),
      missed: c.missed.map((m) => check(m)),
    };
    cases.push(vc);
    if (base.length === 0 || cand.length === 0) {
      inconclusive = true;
      reasons.push(`PR ${c.prNumber}: ${base.length === 0 ? "the baseline" : "the candidate"} has no reviewed run`);
      continue;
    }
    for (const u of vc.unwanted) {
      if (u.baseline > 0) reproduced++;
      if (u.candidate > 0) {
        fail = true;
        reasons.push(`PR ${c.prNumber}: the edited REVIEW.md still produced an unwanted finding at ${u.path}:${u.startLine} in ${u.candidate} of ${cand.length} run(s)`);
      }
    }
    for (const k of vc.keep) {
      if (k.baseline > 0 && k.candidate === 0) {
        fail = true;
        reasons.push(`PR ${c.prNumber}: the edit lost a fixed finding at ${k.path}:${k.startLine} (baseline ${k.baseline} of ${base.length} run(s), candidate none)`);
      }
    }
    for (const m of vc.missed) {
      if (m.candidate * 2 <= cand.length) {
        fail = true;
        reasons.push(`PR ${c.prNumber}: the edited REVIEW.md found the missed issue at ${m.path}:${m.startLine} in ${m.candidate} of ${cand.length} run(s), not more than half`);
      }
    }
  }
  if (i.plan.cases.length === 0) {
    inconclusive = true;
    reasons.push("no source PR could be replayed");
  }
  if (UNWANTED_ACTIONS.has(p.action) && reproduced === 0 && i.plan.cases.length > 0) {
    inconclusive = true;
    reasons.push("the baseline produced none of the unwanted findings: nothing to remove");
  }
  for (const s of i.plan.skipped) reasons.push(`PR ${s.prNumber} not replayed: ${s.reason}`);
  const all = i.runs;
  const validation: ProposalValidation = {
    verdict: fail ? "fail" : inconclusive ? "inconclusive" : "pass",
    reasons,
    at: i.at,
    runsPerCase: i.runsPerCase,
    editedSha256: i.editedSha256,
    servedModels: [...new Set(all.flatMap((r) => r.servedModels))].sort(),
    scripted: i.scripted,
    costUsd: Math.round(all.reduce((n, r) => n + r.costUsd, 0) * 1e6) / 1e6,
    cases,
    skipped: i.plan.skipped,
  };
  return validation;
}
