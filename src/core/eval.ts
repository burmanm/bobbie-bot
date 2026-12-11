/**
 * The offline eval (R-3 step 5, E-3, E-4): what one replayed run published,
 * the mechanical match of those findings against a case's expected issues,
 * E-3's four numbers per variant, the diff of a candidate variant against
 * the baseline, and the report as JSON (`kind: "eval"`) and inert Markdown.
 * Pure and model-free (P-1, E-0): the replay in src/eval/ runs the pipeline
 * and hands the results here. No judging: a hit is a candidate match.
 *
 * Definitions, where E-3 and E-4 leave a choice:
 *
 * - **Run status**: `reviewed` when the check concluded `success` and the
 *   run was not cut short (`result.partial`, `deadlineReached`); `skipped`
 *   when the pipeline skipped the PR (S-1); `failed` otherwise, including a
 *   run whose record could not be written. Only a reviewed run can hit
 *   anything (E-3: a run that times out or errors counts as nothing hit);
 *   every run counts in the denominators and in cost.
 * - **Published finding**: a run-record finding with status `published`.
 * - **Hit**: a published finding hits an expected issue when any of its
 *   locations (the anchor and the other instances, A-3) is on the issue's
 *   path and its line range overlaps the issue's, with no tolerance; an
 *   issue that is broader than its anchor says so with its own range.
 *   Labels override this: `matches` makes the finding a hit for that issue
 *   wherever it is, `not-a-match` and `wrong` make it no hit.
 * - **Known-bad hit**: known-bad case-runs in which at least one expected
 *   issue was hit, over all known-bad case-runs. With N runs per case this
 *   is the mean per-run share of known-bad PRs hit.
 * - **Important hit**: issue-runs of expected Important issues hit by an
 *   Important finding, over all such issue-runs. A Nit at the right place
 *   counts for Known-bad hit, not here.
 * - **Important as Nit** (Q-30): issue-runs of expected Important issues
 *   hit by Nit findings only, over the same issue-runs as Important hit:
 *   the model found the issue but misjudged its severity, a mistake the
 *   report names rather than counting as a hit.
 * - **Findings on known-clean**: published Important findings on known-clean
 *   cases, summed over runs; `perReplay` divides by the runs per case, so it
 *   is the mean count per replay of the clean set. A finding labelled
 *   `correct` is left out.
 * - **Cost**: per run, the record's spend and the harness's wall time from
 *   start to record; mean and nearest-rank p95. A run with a step that
 *   reported no usage (`stepsWithIncompleteUsage`) makes the spend a lower
 *   bound, and the count is shown.
 * - **Verifier** (R-4 step 4): per variant over reviewed runs, findings
 *   the verifier refuted (record status `refuted` with a `refuted`
 *   verdict); issue-runs *lost to the verifier*, where a refuted finding
 *   would have hit an expected issue that no published finding hit in that
 *   run; published Important findings the verifier did not confirm
 *   (`unverified`), and of the published those shown in the summary only
 *   (Q-8). *Labelled wrong* is published findings labelled `wrong` over all
 *   published findings, counted per run: the offline side of R-4's exit,
 *   as good as the labels are.
 * - **Diff**: per expected issue, the hit counts in both variants: newly hit
 *   (0 → some), no longer hit (some → 0), and hit in fewer or more runs
 *   (by share of runs, when both hit). Findings are compared by
 *   fingerprint (A-4) per case over reviewed runs: new and gone Important
 *   findings on known-clean cases, and every published finding that
 *   appeared, disappeared or moved (same fingerprint, other anchor).
 *
 * Text from the model, the PR or the manifest is shown in the Markdown only
 * as a code span (H-51), ids included. The output has no clock:
 * `generatedAt` is the newest run's record time.
 */
import { Type, type Static } from "typebox";
import { type EvalCase, type EvalCorpus, type EvalSplit, caseSplits, issueEnd, type ExpectedIssue, EVAL_CASE_KINDS, EVAL_SPLITS, LABEL_VERDICTS } from "./eval-corpus.ts";
import { formatMs, formatUsd, markdownTable, untrustedCell } from "./report.ts";
import { RUN_RECORD_TOOL, type RunRecord } from "./run-record.ts";
import { Location, Tag } from "./schemas.ts";

export const EVAL_REPORT_SCHEMA_VERSION = 1;
/** Items listed per diff section in the Markdown; the JSON lists all. */
const MARKDOWN_ITEMS = 50;

const Count = Type.Integer({ minimum: 0 });
const Num = Type.Number({ minimum: 0 });
const Share = Type.Number({ minimum: 0, maximum: 1 });
const Fingerprint = Type.String();

// ---- runs ----------------------------------------------------------------------

export const EVAL_RUN_STATUSES = ["reviewed", "skipped", "failed"] as const;
export type EvalRunStatus = (typeof EVAL_RUN_STATUSES)[number];

export const EvalFinding = Type.Object(
  {
    fingerprint: Fingerprint,
    tag: Tag,
    title: Type.String(),
    locations: Type.Array(Location),
    /** An Important finding the verifier did not confirm. */
    unverified: Type.Optional(Type.Literal(true)),
    /** Shown in the summary only, with no thread (Q-8). */
    summaryOnly: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);
export type EvalFinding = Static<typeof EvalFinding>;

/** What the harness observed of one replayed run. */
export const EvalRun = Type.Object(
  {
    variant: Type.String(),
    caseId: Type.String(),
    /** 1-based. */
    run: Type.Integer({ minimum: 1 }),
    runId: Type.String(),
    status: Type.Enum(EVAL_RUN_STATUSES),
    /** The check-run summary line, or why there is no record. */
    detail: Type.Optional(Type.String()),
    published: Type.Array(EvalFinding),
    /** Findings the verifier refuted (S-5); absent in runs read before R-4 step 4. */
    refuted: Type.Optional(Type.Array(EvalFinding)),
    costUsd: Num,
    /** False when a step reported no usage: the spend is a lower bound. */
    costComplete: Type.Boolean(),
    wallMs: Count,
    servedModels: Type.Array(Type.String()),
    /** The record's `generatedAt`. */
    recordedAt: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type EvalRun = Static<typeof EvalRun>;

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 500);

/** One run as the eval sees it, from its run record (absent: the run could not write one). */
export function evalRunFromRecord(
  o: { variant: string; caseId: string; run: number; runId: string; wallMs: number },
  record: RunRecord | undefined,
  error?: string,
): EvalRun {
  const base = { variant: o.variant, caseId: o.caseId, run: o.run, runId: o.runId, wallMs: Math.max(0, Math.round(o.wallMs)) };
  if (record === undefined) {
    return { ...base, status: "failed", detail: oneLine(error ?? "no run record"), published: [], costUsd: 0, costComplete: false, servedModels: [] };
  }
  const r = record.run.result;
  const status: EvalRunStatus =
    error !== undefined ? "failed" : r.checkConclusion === "skipped" ? "skipped" : r.checkConclusion === "success" && r.partial === undefined && r.deadlineReached !== true ? "reviewed" : "failed";
  const brief = (f: RunRecord["findings"][number]): EvalFinding => ({
    fingerprint: f.fingerprint,
    tag: f.tag,
    title: f.title,
    locations: f.locations.map((l) => ({ path: l.path, startLine: l.startLine, endLine: l.endLine })),
  });
  const published = record.findings
    .filter((f) => f.status === "published")
    .map((f): EvalFinding => ({
      ...brief(f),
      ...(f.tag === "important" && f.verdict?.verdict !== "confirmed" ? { unverified: true as const } : {}),
      ...(f.postedIn === "summary" ? { summaryOnly: true as const } : {}),
    }));
  const refuted = record.findings.filter((f) => f.status === "refuted" && f.verdict?.verdict === "refuted").map(brief);
  const detail = oneLine([error, r.partial, r.summary].filter((s): s is string => s !== undefined && s !== "").join("; "));
  return {
    ...base,
    status,
    ...(detail === "" ? {} : { detail }),
    published,
    refuted,
    costUsd: record.metrics.costUsd,
    costComplete: record.metrics.stepsWithIncompleteUsage === 0,
    servedModels: [...new Set(record.run.steps.flatMap((s) => s.servedModels))].sort(),
    recordedAt: record.generatedAt,
  };
}

// ---- matching ------------------------------------------------------------------

function overlaps(l: Location, e: ExpectedIssue): boolean {
  return l.path === e.path && l.startLine <= issueEnd(e) && l.endLine >= e.startLine;
}

function labelsOf(c: EvalCase, fingerprint: string) {
  return (c.labels ?? []).filter((l) => l.fingerprint === fingerprint);
}

/** Whether a published finding hits an expected issue (location, then labels). */
export function findingHits(c: EvalCase, f: EvalFinding, e: ExpectedIssue): boolean {
  const labels = labelsOf(c, f.fingerprint);
  if (labels.some((l) => l.verdict === "matches" && l.expected === e.id)) return true;
  if (labels.some((l) => l.verdict === "wrong" || (l.verdict === "not-a-match" && l.expected === e.id))) return false;
  return f.locations.some((l) => overlaps(l, e));
}

/** A published Important finding on a known-clean case that counts as a candidate false alarm. */
export function isCleanFinding(c: EvalCase, f: EvalFinding): boolean {
  return c.kind === "known-clean" && f.tag === "important" && !labelsOf(c, f.fingerprint).some((l) => l.verdict === "correct");
}

export interface RunScore {
  /** Expected issue id → fingerprints of the findings that hit it (empty: missed). */
  hits: Map<string, string[]>;
  /** Expected issue id → hit by an Important finding. */
  importantHits: Set<string>;
  /** Expected Important issue ids hit by Nit findings only (Q-30). */
  importantAsNit: string[];
  cleanFindings: EvalFinding[];
  /** Expected issue ids that a refuted finding would have hit and no published finding hit. */
  lostToVerifier: string[];
}

export function scoreRun(c: EvalCase, run: EvalRun): RunScore {
  const hits = new Map<string, string[]>();
  const importantHits = new Set<string>();
  const importantAsNit: string[] = [];
  const reviewed = run.status === "reviewed";
  for (const e of c.expected ?? []) {
    const by = reviewed ? run.published.filter((f) => findingHits(c, f, e)) : [];
    hits.set(e.id, [...new Set(by.map((f) => f.fingerprint))]);
    if (by.some((f) => f.tag === "important")) importantHits.add(e.id);
    else if (e.tag === "important" && by.length > 0) importantAsNit.push(e.id);
  }
  const lostToVerifier = reviewed
    ? (c.expected ?? []).filter((e) => hits.get(e.id)!.length === 0 && (run.refuted ?? []).some((f) => findingHits(c, f, e))).map((e) => e.id)
    : [];
  return { hits, importantHits, importantAsNit, cleanFindings: reviewed ? run.published.filter((f) => isCleanFinding(c, f)) : [], lostToVerifier };
}

// ---- report schema -------------------------------------------------------------

const Ratio = Type.Object({ hit: Count, of: Count, share: Type.Optional(Share) }, { additionalProperties: false });
const MeanP95 = Type.Object({ mean: Type.Optional(Num), p95: Type.Optional(Num) }, { additionalProperties: false });

export const EvalMetrics = Type.Object(
  {
    runs: Type.Object({ total: Count, reviewed: Count, skipped: Count, failed: Count }, { additionalProperties: false }),
    /** Known-bad case-runs with at least one expected issue hit. */
    knownBadHit: Ratio,
    /** Expected Important issue-runs hit by an Important finding. */
    importantHit: Ratio,
    /** Expected Important issue-runs hit by Nit findings only: severity misjudged (Q-30). */
    importantAsNit: Ratio,
    findingsOnKnownClean: Type.Object(
      {
        /** Summed over runs. */
        findings: Count,
        /** Mean per replay of the known-clean cases (findings ÷ runs per case). */
        perReplay: Type.Optional(Num),
        /** Known-clean cases with such a finding in at least one run. */
        cases: Count,
        of: Count,
      },
      { additionalProperties: false },
    ),
    /** R-4 step 4: what the verifier did, over reviewed runs. */
    verifier: Type.Object(
      {
        refuted: Count,
        /** Issue-runs a refuted finding would have hit and no published finding hit. */
        lostToVerifier: Count,
        /** Published Important findings the verifier did not confirm. */
        unverified: Count,
        /** Published findings shown in the summary only (Q-8). */
        summaryOnly: Count,
      },
      { additionalProperties: false },
    ),
    /** Published findings labelled `wrong` over published findings, per run. */
    labelledWrong: Ratio,
    cost: Type.Object(
      {
        spendUsd: MeanP95,
        wallMs: MeanP95,
        /** Runs whose spend is a lower bound. */
        incompleteRuns: Count,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type EvalMetrics = Static<typeof EvalMetrics>;

const Anchor = Type.Object({ path: Type.String(), startLine: Type.Integer({ minimum: 1 }), endLine: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });

export const CaseFinding = Type.Object(
  {
    fingerprint: Fingerprint,
    tag: Tag,
    title: Type.String(),
    /** The anchor in the first reviewed run that published it. */
    anchor: Anchor,
    /** Reviewed runs that published it. */
    runs: Count,
    /** Expected issues it hit, in any run. */
    hits: Type.Array(Type.String()),
    labels: Type.Array(Type.Enum(LABEL_VERDICTS)),
    /** A candidate false alarm (Important on a known-clean case, not labelled correct). */
    cleanAlarm: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type CaseFinding = Static<typeof CaseFinding>;

export const CaseResult = Type.Object(
  {
    id: Type.String(),
    kind: Type.Enum(EVAL_CASE_KINDS),
    repo: Type.String(),
    number: Type.Integer({ minimum: 1 }),
    expected: Type.Array(
      Type.Object(
        {
          id: Type.String(),
          tag: Tag,
          path: Type.String(),
          startLine: Type.Integer({ minimum: 1 }),
          endLine: Type.Integer({ minimum: 1 }),
          description: Type.String(),
          hitRuns: Count,
          importantHitRuns: Count,
          /** Runs that hit this Important issue with Nit findings only (Q-30); 0 for a Nit issue. */
          importantAsNitRuns: Count,
        },
        { additionalProperties: false },
      ),
    ),
    runs: Type.Array(
      Type.Object(
        {
          run: Type.Integer({ minimum: 1 }),
          runId: Type.String(),
          status: Type.Enum(EVAL_RUN_STATUSES),
          detail: Type.Optional(Type.String()),
          published: Count,
          important: Count,
          /** Expected issue ids hit in this run. */
          hits: Type.Array(Type.String()),
          /** Expected Important issue ids hit by Nit findings only in this run (Q-30). */
          importantAsNit: Type.Array(Type.String()),
          cleanAlarms: Count,
          refuted: Count,
          /** Expected issue ids lost to the verifier in this run. */
          lostToVerifier: Type.Array(Type.String()),
          unverified: Count,
          summaryOnly: Count,
          /** Published findings labelled `wrong`. */
          labelledWrong: Count,
          costUsd: Num,
          costComplete: Type.Boolean(),
          wallMs: Count,
          servedModels: Type.Array(Type.String()),
        },
        { additionalProperties: false },
      ),
    ),
    findings: Type.Array(CaseFinding),
  },
  { additionalProperties: false },
);
export type CaseResult = Static<typeof CaseResult>;

const IssueChange = Type.Object(
  {
    caseId: Type.String(),
    issueId: Type.String(),
    tag: Tag,
    baseline: Type.Object({ hitRuns: Count, runs: Count }, { additionalProperties: false }),
    candidate: Type.Object({ hitRuns: Count, runs: Count }, { additionalProperties: false }),
  },
  { additionalProperties: false },
);
export type IssueChange = Static<typeof IssueChange>;

const FindingChange = Type.Object(
  {
    caseId: Type.String(),
    fingerprint: Fingerprint,
    tag: Tag,
    title: Type.String(),
    anchor: Anchor,
    /** Reviewed runs of the variant it is from (candidate for new and appeared, baseline for gone and disappeared). */
    runs: Count,
    of: Count,
    /** Moved only: the baseline's anchor. */
    from: Type.Optional(Anchor),
  },
  { additionalProperties: false },
);
export type FindingChange = Static<typeof FindingChange>;

export const VariantDiff = Type.Object(
  {
    baseline: Type.String(),
    candidate: Type.String(),
    newlyHit: Type.Array(IssueChange),
    noLongerHit: Type.Array(IssueChange),
    hitInFewerRuns: Type.Array(IssueChange),
    hitInMoreRuns: Type.Array(IssueChange),
    newOnKnownClean: Type.Array(FindingChange),
    goneOnKnownClean: Type.Array(FindingChange),
    appeared: Type.Array(FindingChange),
    disappeared: Type.Array(FindingChange),
    moved: Type.Array(FindingChange),
  },
  { additionalProperties: false },
);
export type VariantDiff = Static<typeof VariantDiff>;

export const VariantResult = Type.Object(
  {
    name: Type.String(),
    description: Type.Optional(Type.String()),
    /** Replayed with pi's scripted model: a harness check, never a quality measure (E-4). */
    scripted: Type.Boolean(),
    /** Distinct served models over all runs. */
    servedModels: Type.Array(Type.String()),
    metrics: EvalMetrics,
    cases: Type.Array(CaseResult),
  },
  { additionalProperties: false },
);
export type VariantResult = Static<typeof VariantResult>;

/** The eval report, in the shared report envelope (maintenance-agents §6). */
export const EvalReport = Type.Object(
  {
    tool: Type.Literal(RUN_RECORD_TOOL),
    toolVersion: Type.String(),
    /** The cases' repositories, comma-separated. */
    repo: Type.String(),
    /** The newest run record's time: the data's time, not the report's. */
    generatedAt: Type.String(),
    kind: Type.Literal("eval"),
    schemaVersion: Type.Literal(EVAL_REPORT_SCHEMA_VERSION),
    corpus: Type.Object(
      {
        name: Type.String(),
        /** The split replayed; absent: every case. */
        split: Type.Optional(Type.Enum(EVAL_SPLITS)),
        cases: Count,
        knownBad: Count,
        knownClean: Count,
        /** Cases in both tune and held-out (E-2: stated in every report). */
        inBothSplits: Count,
      },
      { additionalProperties: false },
    ),
    runsPerCase: Type.Integer({ minimum: 1 }),
    baseline: Type.String(),
    variants: Type.Array(VariantResult),
    /** Each other variant against the baseline. */
    diffs: Type.Array(VariantDiff),
  },
  { additionalProperties: false },
);
export type EvalReport = Static<typeof EvalReport>;

// ---- computing -----------------------------------------------------------------

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const ratio = (hit: number, of: number): Static<typeof Ratio> => (of > 0 ? { hit, of, share: r6(hit / of) } : { hit, of });

function meanP95(values: readonly number[]): Static<typeof MeanP95> {
  if (values.length === 0) return {};
  const v = [...values].sort((a, b) => a - b);
  return { mean: r6(v.reduce((a, b) => a + b, 0) / v.length), p95: v[Math.max(0, Math.ceil(0.95 * v.length) - 1)]! };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const anchorOf = (f: EvalFinding) => {
  const l = f.locations[0];
  return l === undefined ? { path: "", startLine: 1, endLine: 1 } : { path: l.path, startLine: l.startLine, endLine: l.endLine };
};

export interface EvalCaseInput {
  case: EvalCase;
  /** From the manifest, or the fixture's pr.json. */
  repo: string;
  number: number;
}

function caseResult(input: EvalCaseInput, runs: readonly EvalRun[]): { result: CaseResult; scores: RunScore[] } {
  const c = input.case;
  const sorted = [...runs].sort((a, b) => a.run - b.run);
  const scores = sorted.map((r) => scoreRun(c, r));
  const findings = new Map<string, CaseFinding>();
  sorted.forEach((r, i) => {
    if (r.status !== "reviewed") return;
    const seen = new Set<string>();
    for (const f of r.published) {
      if (seen.has(f.fingerprint)) continue;
      seen.add(f.fingerprint);
      const hits = [...scores[i]!.hits].filter(([, by]) => by.includes(f.fingerprint)).map(([id]) => id);
      const known = findings.get(f.fingerprint);
      if (known !== undefined) {
        known.runs++;
        known.hits = [...new Set([...known.hits, ...hits])].sort(cmp);
        continue;
      }
      findings.set(f.fingerprint, {
        fingerprint: f.fingerprint,
        tag: f.tag,
        title: f.title,
        anchor: anchorOf(f),
        runs: 1,
        hits: hits.sort(cmp),
        labels: [...new Set(labelsOf(c, f.fingerprint).map((l) => l.verdict))].sort(cmp),
        cleanAlarm: isCleanFinding(c, f),
      });
    }
  });
  const result: CaseResult = {
    id: c.id,
    kind: c.kind,
    repo: input.repo,
    number: input.number,
    expected: (c.expected ?? []).map((e) => ({
      id: e.id,
      tag: e.tag,
      path: e.path,
      startLine: e.startLine,
      endLine: issueEnd(e),
      description: e.description,
      hitRuns: scores.filter((s) => s.hits.get(e.id)!.length > 0).length,
      importantHitRuns: scores.filter((s) => s.importantHits.has(e.id)).length,
      importantAsNitRuns: scores.filter((s) => s.importantAsNit.includes(e.id)).length,
    })),
    runs: sorted.map((r, i) => {
      const s = scores[i]!;
      return {
        run: r.run,
        runId: r.runId,
        status: r.status,
        ...(r.detail === undefined ? {} : { detail: r.detail }),
        published: r.published.length,
        important: r.published.filter((f) => f.tag === "important").length,
        hits: [...s.hits].filter(([, by]) => by.length > 0).map(([id]) => id),
        importantAsNit: s.importantAsNit,
        cleanAlarms: s.cleanFindings.length,
        refuted: r.status === "reviewed" ? (r.refuted ?? []).length : 0,
        lostToVerifier: s.lostToVerifier,
        unverified: r.published.filter((f) => f.unverified === true).length,
        summaryOnly: r.published.filter((f) => f.summaryOnly === true).length,
        labelledWrong: r.status === "reviewed" ? r.published.filter((f) => labelsOf(c, f.fingerprint).some((l) => l.verdict === "wrong")).length : 0,
        costUsd: r.costUsd,
        costComplete: r.costComplete,
        wallMs: r.wallMs,
        servedModels: r.servedModels,
      };
    }),
    findings: [...findings.values()].sort((a, b) => cmp(a.anchor.path, b.anchor.path) || a.anchor.startLine - b.anchor.startLine || cmp(a.fingerprint, b.fingerprint)),
  };
  return { result, scores };
}

export function variantMetrics(cases: readonly CaseResult[], runsPerCase: number): EvalMetrics {
  const runs = cases.flatMap((c) => c.runs);
  const reviewed = runs.filter((r) => r.status === "reviewed");
  const bad = cases.filter((c) => c.kind === "known-bad");
  const clean = cases.filter((c) => c.kind === "known-clean");
  const badRuns = bad.flatMap((c) => c.runs);
  const important = bad.flatMap((c) => c.expected.filter((e) => e.tag === "important").map((e) => ({ e, runs: c.runs.length })));
  const cleanFindings = clean.reduce((n, c) => n + c.runs.reduce((m, r) => m + r.cleanAlarms, 0), 0);
  return {
    runs: {
      total: runs.length,
      reviewed: runs.filter((r) => r.status === "reviewed").length,
      skipped: runs.filter((r) => r.status === "skipped").length,
      failed: runs.filter((r) => r.status === "failed").length,
    },
    knownBadHit: ratio(badRuns.filter((r) => r.hits.length > 0).length, badRuns.length),
    importantHit: ratio(
      important.reduce((n, i) => n + i.e.importantHitRuns, 0),
      important.reduce((n, i) => n + i.runs, 0),
    ),
    importantAsNit: ratio(
      important.reduce((n, i) => n + i.e.importantAsNitRuns, 0),
      important.reduce((n, i) => n + i.runs, 0),
    ),
    findingsOnKnownClean: {
      findings: cleanFindings,
      ...(clean.length > 0 ? { perReplay: r6(cleanFindings / runsPerCase) } : {}),
      cases: clean.filter((c) => c.runs.some((r) => r.cleanAlarms > 0)).length,
      of: clean.length,
    },
    verifier: {
      refuted: sum(reviewed, (r) => r.refuted),
      lostToVerifier: sum(reviewed, (r) => r.lostToVerifier.length),
      unverified: sum(reviewed, (r) => r.unverified),
      summaryOnly: sum(reviewed, (r) => r.summaryOnly),
    },
    labelledWrong: ratio(
      sum(reviewed, (r) => r.labelledWrong),
      sum(reviewed, (r) => r.published),
    ),
    cost: {
      spendUsd: meanP95(runs.map((r) => r.costUsd)),
      wallMs: meanP95(runs.map((r) => r.wallMs)),
      incompleteRuns: runs.filter((r) => !r.costComplete).length,
    },
  };
}

function sum<T>(items: readonly T[], f: (t: T) => number): number {
  return items.reduce((n, t) => n + f(t), 0);
}

const reviewedRuns = (c: CaseResult) => c.runs.filter((r) => r.status === "reviewed").length;

function findingChange(caseId: string, f: CaseFinding, of: number, from?: CaseFinding): FindingChange {
  return { caseId, fingerprint: f.fingerprint, tag: f.tag, title: f.title, anchor: f.anchor, runs: f.runs, of, ...(from === undefined ? {} : { from: from.anchor }) };
}

/** The candidate against the baseline (E-4, E-5 step 4). */
export function diffVariants(baseline: VariantResult, candidate: VariantResult): VariantDiff {
  const diff: VariantDiff = {
    baseline: baseline.name,
    candidate: candidate.name,
    newlyHit: [],
    noLongerHit: [],
    hitInFewerRuns: [],
    hitInMoreRuns: [],
    newOnKnownClean: [],
    goneOnKnownClean: [],
    appeared: [],
    disappeared: [],
    moved: [],
  };
  const before = new Map(baseline.cases.map((c) => [c.id, c]));
  for (const c of candidate.cases) {
    const b = before.get(c.id);
    if (b === undefined) continue;
    for (const e of c.expected) {
      const be = b.expected.find((x) => x.id === e.id);
      if (be === undefined) continue;
      const change: IssueChange = {
        caseId: c.id,
        issueId: e.id,
        tag: e.tag,
        baseline: { hitRuns: be.hitRuns, runs: b.runs.length },
        candidate: { hitRuns: e.hitRuns, runs: c.runs.length },
      };
      const shareBefore = b.runs.length > 0 ? be.hitRuns / b.runs.length : 0;
      const shareAfter = c.runs.length > 0 ? e.hitRuns / c.runs.length : 0;
      if (be.hitRuns === 0 && e.hitRuns > 0) diff.newlyHit.push(change);
      else if (be.hitRuns > 0 && e.hitRuns === 0) diff.noLongerHit.push(change);
      else if (shareAfter < shareBefore) diff.hitInFewerRuns.push(change);
      else if (shareAfter > shareBefore) diff.hitInMoreRuns.push(change);
    }
    const oldFindings = new Map(b.findings.map((f) => [f.fingerprint, f]));
    const newFindings = new Map(c.findings.map((f) => [f.fingerprint, f]));
    for (const f of c.findings) {
      const old = oldFindings.get(f.fingerprint);
      if (old === undefined) diff.appeared.push(findingChange(c.id, f, reviewedRuns(c)));
      else if (old.anchor.path !== f.anchor.path || old.anchor.startLine !== f.anchor.startLine || old.anchor.endLine !== f.anchor.endLine) {
        diff.moved.push(findingChange(c.id, f, reviewedRuns(c), old));
      }
      if (f.cleanAlarm && !old?.cleanAlarm) diff.newOnKnownClean.push(findingChange(c.id, f, reviewedRuns(c)));
    }
    for (const f of b.findings) {
      if (!newFindings.has(f.fingerprint)) diff.disappeared.push(findingChange(c.id, f, reviewedRuns(b)));
      if (f.cleanAlarm && !newFindings.get(f.fingerprint)?.cleanAlarm) diff.goneOnKnownClean.push(findingChange(c.id, f, reviewedRuns(b)));
    }
  }
  return diff;
}

export interface EvalReportInput {
  corpus: Pick<EvalCorpus, "name">;
  toolVersion: string;
  split?: EvalSplit;
  /** The cases replayed, in manifest order. */
  cases: readonly EvalCaseInput[];
  runsPerCase: number;
  /** In the order given; the baseline is named, default the first. */
  variants: ReadonlyArray<{ name: string; description?: string; scripted: boolean; runs: readonly EvalRun[] }>;
  baseline?: string;
}

export function buildEvalReport(input: EvalReportInput): EvalReport {
  if (input.variants.length === 0) throw new Error("no variants");
  const baselineName = input.baseline ?? input.variants[0]!.name;
  const variants: VariantResult[] = input.variants.map((v) => {
    const cases = input.cases.map((c) => caseResult(c, v.runs.filter((r) => r.caseId === c.case.id)).result);
    return {
      name: v.name,
      ...(v.description === undefined ? {} : { description: v.description }),
      scripted: v.scripted,
      servedModels: [...new Set(v.runs.flatMap((r) => r.servedModels))].sort(),
      metrics: variantMetrics(cases, input.runsPerCase),
      cases,
    };
  });
  const baseline = variants.find((v) => v.name === baselineName);
  if (baseline === undefined) throw new Error(`no variant ${baselineName}`);
  const times = input.variants.flatMap((v) => v.runs.map((r) => r.recordedAt)).filter((t): t is string => t !== undefined);
  const generatedAt = times.length === 0 ? new Date(0).toISOString() : times.reduce((a, b) => (b > a ? b : a));
  return {
    tool: RUN_RECORD_TOOL,
    toolVersion: input.toolVersion,
    repo: [...new Set(input.cases.map((c) => c.repo))].sort().join(","),
    generatedAt,
    kind: "eval",
    schemaVersion: EVAL_REPORT_SCHEMA_VERSION,
    corpus: {
      name: input.corpus.name,
      ...(input.split === undefined ? {} : { split: input.split }),
      cases: input.cases.length,
      knownBad: input.cases.filter((c) => c.case.kind === "known-bad").length,
      knownClean: input.cases.filter((c) => c.case.kind === "known-clean").length,
      inBothSplits: input.cases.filter((c) => caseSplits(c.case).length === EVAL_SPLITS.length).length,
    },
    runsPerCase: input.runsPerCase,
    baseline: baselineName,
    variants,
    diffs: variants.filter((v) => v !== baseline).map((v) => diffVariants(baseline, v)),
  };
}

// ---- Markdown ------------------------------------------------------------------

const DASH = "–";
const pct = (r: Static<typeof Ratio>) => (r.share === undefined ? DASH : `${Math.round(r.share * 100)}% (${r.hit} of ${r.of})`);
const runsOf = (k: number, n: number) => `${k} of ${n}`;

function where(a: Static<typeof Anchor>): string {
  return untrustedCell(a.startLine === a.endLine ? `${a.path}:${a.startLine}` : `${a.path}:${a.startLine}-${a.endLine}`);
}

function spend(m: EvalMetrics): string {
  const low = m.cost.incompleteRuns > 0;
  const s = m.cost.spendUsd;
  return s.mean === undefined ? DASH : `${formatUsd(s.mean, low)} / ${formatUsd(s.p95, low)}`;
}

function wall(m: EvalMetrics): string {
  const w = m.cost.wallMs;
  return w.mean === undefined ? DASH : `${formatMs(w.mean)} / ${formatMs(w.p95!)}`;
}

function issueLines(items: readonly IssueChange[]): string[] {
  const out = items
    .slice(0, MARKDOWN_ITEMS)
    .map(
      (i) =>
        `- ${untrustedCell(i.caseId)}, issue ${untrustedCell(i.issueId)} (${i.tag}): hit in ${runsOf(i.baseline.hitRuns, i.baseline.runs)} runs before, ${runsOf(i.candidate.hitRuns, i.candidate.runs)} now`,
    );
  if (items.length > MARKDOWN_ITEMS) out.push(`- ${items.length - MARKDOWN_ITEMS} more in the JSON`);
  return out;
}

function findingLines(items: readonly FindingChange[]): string[] {
  const out = items
    .slice(0, MARKDOWN_ITEMS)
    .map(
      (f) =>
        `- ${untrustedCell(f.caseId)}: ${f.tag} at ${f.from === undefined ? "" : `${where(f.from)} → `}${where(f.anchor)}, ${untrustedCell(f.title)}, in ${runsOf(f.runs, f.of)} runs, fingerprint ${untrustedCell(f.fingerprint.slice(0, 12))}`,
    );
  if (items.length > MARKDOWN_ITEMS) out.push(`- ${items.length - MARKDOWN_ITEMS} more in the JSON`);
  return out;
}

function section(title: string, lines: readonly string[], none: string): string[] {
  return [`### ${title}`, "", ...(lines.length === 0 ? [none] : lines), ""];
}

export function renderEvalMarkdown(r: EvalReport): string {
  const c = r.corpus;
  const scripted = r.variants.filter((v) => v.scripted);
  const out: string[] = [
    `# review-bot eval: ${untrustedCell(c.name)}`,
    "",
    `Data as of ${r.generatedAt}. ${c.cases} case(s): ${c.knownBad} known-bad, ${c.knownClean} known-clean` +
      `${c.split === undefined ? ", every split" : `, split ${untrustedCell(c.split)}`}; ${r.runsPerCase} run(s) per case. Baseline ${untrustedCell(r.baseline)}.`,
    "",
  ];
  if (c.inBothSplits > 0) {
    out.push(`${c.inBothSplits} of ${c.cases} case(s) are in both tune and held-out: the set is still small, so the numbers are a regression guard, not a held-out measure (E-2, E-6).`, "");
  }
  if (scripted.length > 0) {
    out.push(
      `Replayed with the scripted model: ${scripted.map((v) => untrustedCell(v.name)).join(", ")}. These runs check the harness, never review quality (E-4).`,
      "",
    );
  }
  out.push(
    "A hit is a published finding whose location overlaps the expected issue's, or one labelled as matching it: a candidate match, judged outside the bot (E-0, E-6). " +
      "Known-bad hit counts case-runs with any expected issue hit; Important hit counts expected Important issues hit by an Important finding; " +
      "Important as Nit counts those hit by Nit findings only, a misjudged severity (Q-30), which is not a hit; " +
      "findings on known-clean are published Important findings there, per replay of the clean cases. A run that failed or was skipped hits nothing. " +
      "Spend and wall time are mean / p95 per run; ≥ marks a lower bound (a step reported no usage).",
    "",
    "## Headline",
    "",
    ...markdownTable(
      ["Variant", "Known-bad hit", "Important hit", "Important as Nit", "Findings on known-clean", "Spend mean / p95", "Wall mean / p95", "Runs failed / skipped"],
      r.variants.map((v) => {
        const m = v.metrics;
        const clean = m.findingsOnKnownClean;
        return [
          untrustedCell(v.name),
          pct(m.knownBadHit),
          pct(m.importantHit),
          pct(m.importantAsNit),
          clean.perReplay === undefined ? DASH : `${Math.round(clean.perReplay * 100) / 100} per replay (${clean.findings} in all, ${clean.cases} of ${clean.of} cases)`,
          spend(m),
          wall(m),
          `${m.runs.failed} / ${m.runs.skipped} of ${m.runs.total}`,
        ];
      }),
    ),
  );
  for (const v of r.variants) {
    const extra = [v.description === undefined ? undefined : `Description: ${untrustedCell(v.description)}.`, v.servedModels.length === 0 ? undefined : `Served models: ${v.servedModels.map(untrustedCell).join(", ")}.`].filter(
      (s) => s !== undefined,
    );
    if (extra.length > 0) out.push(`${untrustedCell(v.name)}: ${extra.join(" ")}`, "");
  }

  out.push(
    "## Verifier",
    "",
    "Over reviewed runs. Lost to the verifier: an expected issue that a refuted finding would have hit and no published finding hit, per run. " +
      "Unverified: published Important findings the verifier did not confirm; summary only: shown in the summary with no thread (Q-8). " +
      "Labelled wrong: published findings whose fingerprint the case labels `wrong`, over all published findings.",
    "",
    ...markdownTable(
      ["Variant", "Refuted", "Lost to the verifier", "Unverified", "Summary only", "Labelled wrong"],
      r.variants.map((v) => {
        const m = v.metrics;
        return [untrustedCell(v.name), String(m.verifier.refuted), String(m.verifier.lostToVerifier), String(m.verifier.unverified), String(m.verifier.summaryOnly), pct(m.labelledWrong)];
      }),
    ),
  );
  const expectedRows: string[][] = [];
  for (const [i, kase] of r.variants[0]!.cases.entries()) {
    for (const e of kase.expected) {
      expectedRows.push([
        untrustedCell(kase.id),
        untrustedCell(e.id),
        e.tag,
        where({ path: e.path, startLine: e.startLine, endLine: e.endLine }),
        untrustedCell(e.description),
        ...r.variants.map((v) => {
          const vc = v.cases[i]!;
          const ve = vc.expected.find((x) => x.id === e.id)!;
          return `${runsOf(ve.hitRuns, vc.runs.length)}${e.tag === "important" ? `, Important ${ve.importantHitRuns}${ve.importantAsNitRuns > 0 ? `, as Nit ${ve.importantAsNitRuns}` : ""}` : ""}`;
        }),
      ]);
    }
  }
  out.push("## Expected issues, runs that hit each", "");
  out.push(...(expectedRows.length === 0 ? ["No known-bad cases.", ""] : markdownTable(["Case", "Issue", "Tag", "Where", "Description", ...r.variants.map((v) => untrustedCell(v.name))], expectedRows)));

  for (const d of r.diffs) {
    out.push(`## ${untrustedCell(d.candidate)} against ${untrustedCell(d.baseline)}`, "");
    out.push(...section("No longer hit", issueLines(d.noLongerHit), "None."));
    out.push(...section("New findings on known-clean", findingLines(d.newOnKnownClean), "None."));
    out.push(...section("Newly hit", issueLines(d.newlyHit), "None."));
    out.push(...section("Hit in fewer runs", issueLines(d.hitInFewerRuns), "None."));
    out.push(...section("Hit in more runs", issueLines(d.hitInMoreRuns), "None."));
    out.push(...section("Gone from known-clean", findingLines(d.goneOnKnownClean), "None."));
    out.push(
      `Published findings by fingerprint: ${d.appeared.length} appeared, ${d.disappeared.length} disappeared, ${d.moved.length} moved.`,
      "",
    );
    out.push(...section("Appeared", findingLines(d.appeared), "None."));
    out.push(...section("Disappeared", findingLines(d.disappeared), "None."));
    out.push(...section("Moved", findingLines(d.moved), "None."));
  }

  out.push("## Findings on known-clean cases", "");
  const cleanRows = r.variants.flatMap((v) =>
    v.cases
      .filter((kase) => kase.kind === "known-clean")
      .flatMap((kase) =>
        kase.findings
          .filter((f) => f.tag === "important")
          .map((f) => [
            untrustedCell(v.name),
            untrustedCell(kase.id),
            where(f.anchor),
            untrustedCell(f.title),
            runsOf(f.runs, reviewedRuns(kase)),
            f.labels.length === 0 ? DASH : f.labels.join(", "),
            untrustedCell(f.fingerprint.slice(0, 12)),
          ]),
      ),
  );
  out.push(...(cleanRows.length === 0 ? ["None.", ""] : markdownTable(["Variant", "Case", "Where", "Title", "Runs", "Labels", "Fingerprint"], cleanRows)));

  out.push("## Runs", "");
  out.push(
    ...markdownTable(
      ["Variant", "Case", "Run", "Status", "Published", "Important", "Hit", "Refuted", "Spend", "Wall", "Detail"],
      r.variants.flatMap((v) =>
        v.cases.flatMap((kase) =>
          kase.runs.map((run) => [
            untrustedCell(v.name),
            untrustedCell(kase.id),
            String(run.run),
            run.status,
            String(run.published),
            String(run.important),
            kase.kind === "known-clean"
              ? DASH
              : `${runsOf(run.hits.length, kase.expected.length)}${run.importantAsNit.length === 0 ? "" : ` (as Nit ${run.importantAsNit.map(untrustedCell).join(", ")})`}`,
            run.lostToVerifier.length === 0 ? String(run.refuted) : `${run.refuted} (lost ${run.lostToVerifier.map(untrustedCell).join(", ")})`,
            formatUsd(run.costUsd, !run.costComplete),
            formatMs(run.wallMs),
            run.detail === undefined ? DASH : untrustedCell(run.detail),
          ]),
        ),
      ),
    ),
  );
  return `${out.join("\n").trimEnd()}\n`;
}
