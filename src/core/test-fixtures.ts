/** Shared builders for core unit tests. Not imported by production code. */
import type { FindingOutcome, PrOutcomes } from "./outcomes.ts";
import { gateRunRecord, type RunRecord } from "./run-record.ts";
import type { PrMetrics } from "./pr-metrics.ts";
import type { Finding, ProducerFinding } from "./schemas.ts";

export function producer(over: Partial<ProducerFinding> = {}): ProducerFinding {
  return {
    tag: "important",
    category: "correctness",
    locations: [{ path: "pkg/a.go", startLine: 4, endLine: 4 }],
    title: "Nil map write",
    body: "Writing to a nil map panics on every reconcile of a new datacenter.",
    evidence: [{ root: "head", path: "pkg/a.go", startLine: 4, endLine: 4, quote: "m[k] = v" }],
    traced: ["pkg/a.go:1-5"],
    assumed: [],
    mechanizable: { possible: false },
    confidence: 0.8,
    ...over,
  };
}

let seq = 0;
export function finding(over: Partial<Finding> = {}): Finding {
  seq++;
  return {
    ...producer(),
    id: `f${seq}`,
    fingerprint: `fp${seq}`,
    fingerprintVersion: 1,
    source: "reviewer:main",
    status: "proposed",
    ...over,
  };
}

/** A valid per-PR metrics record (O-1) with nothing in it; `over` replaces whole top-level fields. */
export function prMetricsRecord(over: Partial<PrMetrics> & { prNumber: number }): PrMetrics {
  return {
    tool: "review-bot",
    toolVersion: "0.0.0",
    repo: "o/r",
    generatedAt: "2026-11-30T00:00:00.000Z",
    kind: "pr-metrics",
    schemaVersion: 1,
    state: "merged",
    runs: { total: 1, published: 1, skipped: 0, failed: 0, quiet: 0 },
    rounds: 1,
    cost: { usd: 0, usdCompleteStepsOnly: 0, stepsWithIncompleteUsage: 0, complete: true, billed: true },
    servedModels: [],
    methodSkillHashes: [],
    botComments: { findings: { important: 0, nit: 0, preExisting: 0 }, replies: 0 },
    important: { published: 0, fixed: 0 },
    rejectedByPeople: { wrong: 0, intentional: 0, notWorthIt: 0 },
    unlabelled: 0,
    open: 0,
    humanThreads: { total: 0, changed: 0 },
    missed: { count: 0, droppedNearby: 0, locations: [] },
    timings: { authorTurnaroundMs: [], backToAuthor: 0 },
    ...over,
  };
}

/** A valid outcomes record (L-2) carrying only counts. */
export function prOutcomesRecord(o: { repo?: string; prNumber: number; generatedAt?: string } & Partial<PrOutcomes["metrics"]>): PrOutcomes {
  const { repo, prNumber, generatedAt, ...counts } = o;
  return {
    tool: "review-bot",
    toolVersion: "0.0.0",
    repo: repo ?? "o/r",
    generatedAt: generatedAt ?? "2026-11-30T00:00:00.000Z",
    kind: "outcomes",
    schemaVersion: 1,
    prNumber,
    metrics: { published: 0, fixed: 0, wrong: 0, intentional: 0, notWorthIt: 0, unlabelled: 0, open: 0, ...counts },
    findings: [],
  };
}

let outcomeSeq = 1000;

/** One decided finding outcome (L-2): a maintainer's `[wrong]` by default. A key given as undefined is left out. */
export function findingOutcome(over: { [K in keyof FindingOutcome]?: FindingOutcome[K] | undefined } & { path?: string } = {}): FindingOutcome {
  const { path, ...rest } = over;
  const id = outcomeSeq++;
  const o: Record<string, unknown> = {
    fingerprint: id.toString(16).padStart(64, "0"),
    fingerprintVersion: 1,
    runId: "100",
    commentId: String(id),
    tag: "important",
    category: "correctness",
    anchor: { path: path ?? "pkg/a/x.go", startLine: 3, endLine: 5 },
    mechanizable: false,
    threadResolved: true,
    threadOutdated: false,
    reactions: { up: 0, down: 0 },
    outcome: "wrong",
    signal: "reply-prefix",
    actorRole: "maintainer",
    byPrAuthor: false,
    reason: "the cache is per request",
    at: "2026-11-10T10:00:00Z",
    ...rest,
  };
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o as FindingOutcome;
}

/** A PR's outcomes record holding these findings. */
export function prOutcomesWith(prNumber: number, findings: FindingOutcome[], repo = "o/r"): PrOutcomes {
  return { ...prOutcomesRecord({ repo, prNumber, published: findings.length }), findings };
}

/** A review run record of PR `pr` that published `findings` (default: none) and started at `at`. */
export function runRecordWith(o: { pr: number; runId: string; at: string; findings?: Finding[]; repo?: string; baseSha?: string; headSha?: string }): RunRecord {
  const at = new Date(o.at);
  const r = gateRunRecord({
    repo: o.repo ?? "o/r",
    prNumber: o.pr,
    baseSha: o.baseSha ?? "1".repeat(40),
    headSha: o.headSha ?? "2".repeat(40),
    runId: o.runId,
    trigger: "pull_request_target",
    startedAt: at,
    finishedAt: at,
    conclusion: "neutral",
    summary: "x",
    kind: "superseded",
    piVersion: "1.5.2",
    botVersion: "0.0.0",
    fingerprintVersion: 1,
  });
  r.findings = o.findings ?? [];
  r.run.result = { checkConclusion: "success", summary: "reviewed", publishedCommentIds: [] };
  return r;
}
