/**
 * Metrics export (O-2 point 4, O-5, R-7 step 1): the O-1 numbers as the
 * Prometheus series O-5 names, computed from the store alone (run records,
 * per-PR metrics records, outcomes). Pure and model-free; no clock but the
 * store's own. Two renderings of one family list: OpenMetrics text (the
 * first delivery, Q-26) and OTLP/HTTP JSON (`otlp.ts`).
 *
 * As built, where O-5 leaves a choice:
 *
 * - **Counters are totals over the stored history**, recomputed on every
 *   export (O-5 "Source and time"). The text carries no timestamps: the
 *   scraper's time is the sample time.
 * - **Per run** series count every stored run record, gate records
 *   included. *Result* follows the per-PR record (pr-metrics.ts): published
 *   when the run posted anything, else skipped, failed (neutral) or quiet.
 * - **Per PR** series count PRs whose metrics record says merged or
 *   closed; open PRs only in `review_bot_prs_open`. Outcomes are the PR's
 *   stored outcomes; a published finding with none is `outcome="none"`,
 *   `actor_role="none"`.
 * - **`status`** on findings is the record's final status with `refuted`
 *   split by whether the verifier refuted it (`refuted-verifier`) or not
 *   (`refuted-grounding`): 8 values, so 24 combinations with `tag`.
 * - **`model` and `method`** as O-5 says; a value that is not a plain model
 *   id (letters, digits, `._:/@+-`) is `invalid`, a step with none
 *   `unknown`, a PR with no method hash `unknown`. Each label space (a
 *   step's model, a PR's model key, a PR's method) is capped separately at
 *   10 values per repository: the 9 seen most recently (a run's start, a
 *   PR's end), the rest `other`.
 * - **Zero filling**: fixed enumerations are written for every
 *   combination, and for every `model` / `method` value that occurs, every
 *   combination of the fixed labels that go with it.
 * - **Harvest health** gauges need the harvest run's own times, which the
 *   store does not keep: they are written only when the caller passes them.
 *   `review_bot_build_info` is always written.
 */
import type { PrOutcomes } from "./outcomes.ts";
import type { PrMetrics } from "./pr-metrics.ts";
import type { RunRecord } from "./run-record.ts";
import { STATUSES, TAGS } from "./schemas.ts";

// ---- the family model --------------------------------------------------------------

export type Labels = ReadonlyArray<readonly [string, string]>;

export interface Sample {
  labels: Labels;
  value: number;
}

export interface HistogramSample {
  labels: Labels;
  /** Upper bounds, ascending, without +Inf. */
  bounds: readonly number[];
  /** Observations per bucket, not cumulative: one per bound, then the overflow. */
  bucketCounts: number[];
  count: number;
  sum: number;
}

export interface MetricFamily {
  /** Prometheus family name; a counter's samples add `_total`. */
  name: string;
  type: "counter" | "gauge" | "histogram";
  /** OpenMetrics unit, when the name ends in it. */
  unit?: "seconds" | "usd";
  help: string;
  /** OTel instrument name and unit (O-5 "Naming"). */
  otel: { name: string; unit: string };
  samples: Sample[];
  histograms: HistogramSample[];
}

// ---- inputs --------------------------------------------------------------------------

export interface MetricsRepoInput {
  repo: string;
  records: readonly RunRecord[];
  prMetrics: readonly PrMetrics[];
  outcomes: readonly PrOutcomes[];
}

/** One harvest run's own figures (O-5 "Harvest health"); the store does not keep them. */
export interface HarvestHealth {
  repo: string;
  /** ISO times. */
  lastRunAt: string;
  lastSuccessAt?: string;
  durationMs: number;
  refusedArtifacts: number;
  errors: number;
}

export interface MetricsInput {
  /** `<name>` of `ai-review/<name>`: one store holds one reviewer's data. */
  reviewer: string;
  version: string;
  repos: readonly MetricsRepoInput[];
  harvest?: readonly HarvestHealth[];
}

// ---- constants (O-5) -------------------------------------------------------------------

export const RUN_RESULTS = ["published", "skipped", "failed", "quiet"] as const;
export const STEP_ROLES = ["reviewer", "verifier", "learner"] as const;
const USAGE = ["complete", "incomplete"] as const;
const BOOL = ["true", "false"] as const;
const TOKEN_KINDS = ["input", "output", "cache_read", "cache_write"] as const;
export const FINDING_STATUSES = [...STATUSES.filter((s) => s !== "refuted"), "refuted-grounding", "refuted-verifier"] as const;
export const EXPORT_OUTCOMES = ["fixed", "wrong", "intentional", "not-worth-it", "unlabelled", "none"] as const;
export const EXPORT_ACTOR_ROLES = ["maintainer", "contributor", "bot", "none"] as const;
const PR_STATES = ["merged", "closed"] as const;

export const TIMING_BOUNDS = [60, 300, 900, 1800, 3600, 7200, 14400, 28800, 86400, 172800, 345600, 604800, 1209600] as const;
export const RUN_DURATION_BOUNDS = [30, 60, 120, 300, 600, 900, 1200, 1800, 2700, 3600] as const;
export const PR_COST_BOUNDS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20] as const;
export const ROUNDS_BOUNDS = [1, 2, 3, 4, 5, 7, 10] as const;

/** Per label space and repository (O-5): the 9 most recent values, then `other`. */
export const LABEL_VALUE_CAP = 10;
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

// ---- building ---------------------------------------------------------------------------

class Family {
  readonly f: MetricFamily;
  private readonly index = new Map<string, Sample | HistogramSample>();
  constructor(f: Omit<MetricFamily, "samples" | "histograms">) {
    this.f = { ...f, samples: [], histograms: [] };
  }
  private key(labels: Labels): string {
    return JSON.stringify(labels);
  }
  /** Add to a counter or gauge sample, creating it at 0. */
  add(labels: Labels, by = 0): void {
    const k = this.key(labels);
    let s = this.index.get(k) as Sample | undefined;
    if (s === undefined) {
      s = { labels, value: 0 };
      this.index.set(k, s);
      this.f.samples.push(s);
    }
    s.value += by;
  }
  set(labels: Labels, value: number): void {
    this.add(labels);
    (this.index.get(this.key(labels)) as Sample).value = value;
  }
  /** Observe into a histogram sample, creating it empty; `value` undefined only creates it. */
  observe(labels: Labels, bounds: readonly number[], value?: number): void {
    const k = this.key(labels);
    let h = this.index.get(k) as HistogramSample | undefined;
    if (h === undefined) {
      h = { labels, bounds, bucketCounts: new Array<number>(bounds.length + 1).fill(0), count: 0, sum: 0 };
      this.index.set(k, h);
      this.f.histograms.push(h);
    }
    if (value === undefined || !Number.isFinite(value) || value < 0) return;
    const i = bounds.findIndex((b) => value <= b);
    h.bucketCounts[i === -1 ? bounds.length : i]!++;
    h.count++;
    h.sum += value;
  }
}

/** Every combination of the given label value lists, in order. */
function combos(lists: ReadonlyArray<readonly [string, readonly string[]]>): Array<Array<[string, string]>> {
  let out: Array<Array<[string, string]>> = [[]];
  for (const [name, values] of lists) out = out.flatMap((c) => values.map((v) => [...c, [name, v] as [string, string]]));
  return out;
}

function modelValue(id: string): string {
  return SAFE_MODEL.test(id) ? id : "invalid";
}

/** A step's served model as a label value (O-5): one, `multiple`, or `unknown`. */
export function stepModel(servedModels: readonly string[]): string {
  const distinct = [...new Set(servedModels)];
  if (distinct.length === 0) return "unknown";
  if (distinct.length > 1) return "multiple";
  return modelValue(distinct[0]!);
}

/** A PR's model key (O-5): its served models, sorted, joined with `+`. */
export function prModel(m: PrMetrics): string {
  const ids = [...new Set(m.servedModels.map(modelValue))].sort();
  return ids.length === 0 ? "unknown" : ids.join("+");
}

/** A PR's method (O-5): the shared method-skill hash's first 12 hex digits, `mixed`, or `unknown`. */
export function prMethod(m: PrMetrics): string {
  const hashes = [...new Set(m.methodSkillHashes)];
  if (hashes.length === 0) return "unknown";
  if (hashes.length > 1) return "mixed";
  return /^[0-9a-f]{12,}$/.test(hashes[0]!) ? hashes[0]!.slice(0, 12) : "unknown";
}

/** Label value → itself, or `other` beyond the cap, keeping the most recently seen (O-5). */
export function capValues(seen: ReadonlyMap<string, string>, cap = LABEL_VALUE_CAP): (v: string) => string {
  if (seen.size <= cap) return (v) => v;
  const keep = new Set(
    [...seen]
      .sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : a[0] < b[0] ? -1 : 1))
      .slice(0, cap - 1)
      .map(([v]) => v),
  );
  return (v) => (keep.has(v) ? v : "other");
}

function noteSeen(seen: Map<string, string>, value: string, at: string): void {
  const prev = seen.get(value);
  if (prev === undefined || at > prev) seen.set(value, at);
}

const seconds = (fromIso: string | undefined, toIso: string | undefined): number | undefined => {
  if (fromIso === undefined || toIso === undefined) return undefined;
  const d = (Date.parse(toIso) - Date.parse(fromIso)) / 1000;
  return Number.isFinite(d) && d >= 0 ? d : undefined;
};

export function runResult(r: RunRecord): (typeof RUN_RESULTS)[number] {
  if (r.run.result.publishedCommentIds.length > 0) return "published";
  if (r.run.result.checkConclusion === "skipped") return "skipped";
  if (r.run.result.checkConclusion === "neutral") return "failed";
  return "quiet";
}

const TIMINGS = [
  ["time_to_first_bot_review", "timeToFirstBotReviewMs", "PR ready for review to the first published bot review", true],
  ["bot_phase", "botPhaseMs", "First bot review to the human-approval request", true],
  ["time_to_human_request", "timeToHumanRequestMs", "PR ready for review to the human-approval request", true],
  ["time_to_first_human_review", "timeToFirstHumanReviewMs", "Human-approval request to the first human review", true],
  ["total", "totalMs", "PR ready for review to merge or close", true],
] as const;

/** The O-5 families for a store, in a fixed order. */
export function buildMetricFamilies(input: MetricsInput): MetricFamily[] {
  const fam = (name: string, type: MetricFamily["type"], help: string, otelName: string, otelUnit: string, unit?: MetricFamily["unit"]) =>
    new Family({ name, type, help, otel: { name: otelName, unit: otelUnit }, ...(unit === undefined ? {} : { unit }) });

  const runs = fam("review_bot_runs", "counter", "Review runs stored, by result.", "review_bot.runs", "{run}");
  const steps = fam("review_bot_steps", "counter", "Model steps, by role, served model and whether usage is complete.", "review_bot.steps", "{step}");
  const cost = fam(
    "review_bot_cost_usd",
    "counter",
    "Model spend in USD by role and served model; steps with incomplete usage add 0 (read with review_bot_steps_total{usage=\"incomplete\"}).",
    "review_bot.cost_usd",
    "{USD}",
    "usd",
  );
  const tokens = fam("review_bot_tokens", "counter", "Tokens by role, served model and kind.", "review_bot.tokens", "{token}");
  const runDuration = fam("review_bot_run_duration_seconds", "histogram", "Wall time of a review run.", "review_bot.run.duration", "s", "seconds");
  const ciWait = fam("review_bot_ci_wait_seconds", "histogram", "Head seen to CI completed (C-9).", "review_bot.ci_wait", "s", "seconds");
  const queueWait = fam("review_bot_queue_wait_seconds", "histogram", "CI completed (else head seen) to the review starting.", "review_bot.queue_wait", "s", "seconds");
  const findings = fam("review_bot_findings", "counter", "Findings proposed, by tag and final status.", "review_bot.findings", "{finding}");
  const questions = fam("review_bot_questions", "counter", "Questions for the author.", "review_bot.questions", "{question}");
  const needsHuman = fam("review_bot_needs_human", "counter", "Needs-human notes.", "review_bot.needs_human", "{note}");
  const prsClosed = fam("review_bot_prs_closed", "counter", "PRs merged or closed.", "review_bot.prs_closed", "{pr}");
  const prsOpen = fam("review_bot_prs_open", "gauge", "PRs open now.", "review_bot.prs_open", "{pr}");
  const prRounds = fam("review_bot_pr_rounds", "histogram", "Bot review rounds per ended PR.", "review_bot.pr.rounds", "{round}");
  const prCost = fam("review_bot_pr_cost_usd", "histogram", "Model spend per ended PR in USD; incomplete usage makes it a lower bound.", "review_bot.pr.cost_usd", "{USD}", "usd");
  const outcomes = fam("review_bot_finding_outcomes", "counter", "Published findings of ended PRs, by outcome (L-2).", "review_bot.finding_outcomes", "{finding}");
  const humanThreads = fam("review_bot_human_threads", "counter", "Review threads started by people on ended PRs, by whether the lines changed.", "review_bot.human_threads", "{thread}");
  const missed = fam("review_bot_missed_findings", "counter", "Changed human threads with no bot finding nearby.", "review_bot.missed_findings", "{finding}");
  const timings = TIMINGS.map(([n, , help, byState]) => ({
    byState,
    f: fam(`review_bot_pr_${n}_seconds`, "histogram", `${help}.`, `review_bot.pr.${n}`, "s", "seconds"),
  }));
  const turnaround = fam("review_bot_pr_author_turnaround_seconds", "histogram", "Bot review to the author's next push, one per round (an estimate).", "review_bot.pr.author_turnaround", "s", "seconds");
  const humanReview = fam("review_bot_pr_human_review_seconds", "histogram", "Human-approval request to merge, merged PRs only.", "review_bot.pr.human_review", "s", "seconds");
  const backToAuthor = fam("review_bot_pr_back_to_author", "counter", "Human reviews requesting changes after the human-approval request.", "review_bot.pr.back_to_author", "{review}");
  const health = {
    lastSuccess: fam("review_bot_harvest_last_success_timestamp_seconds", "gauge", "When the harvest last succeeded.", "review_bot.harvest.last_success_timestamp", "s", "seconds"),
    lastRun: fam("review_bot_harvest_last_run_timestamp_seconds", "gauge", "When the harvest last ran.", "review_bot.harvest.last_run_timestamp", "s", "seconds"),
    duration: fam("review_bot_harvest_duration_seconds", "gauge", "How long the last harvest took.", "review_bot.harvest.duration", "s", "seconds"),
    refused: fam("review_bot_harvest_refused_artifacts", "gauge", "Artifacts the last harvest refused.", "review_bot.harvest.refused_artifacts", "{artifact}"),
    errors: fam("review_bot_harvest_errors", "gauge", "Errors in the last harvest.", "review_bot.harvest.errors", "{error}"),
  };
  const buildInfo = fam("review_bot_build_info", "gauge", "The exporting bot's version.", "review_bot.build_info", "1");

  for (const r of [...input.repos].sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0))) {
    const base: Labels = [
      ["repo", r.repo],
      ["reviewer", input.reviewer],
    ];
    const L = (...more: Array<[string, string]>): Labels => [...base, ...more];

    // Label caps, per repository and label space.
    const stepSeen = new Map<string, string>();
    for (const rec of r.records) for (const s of rec.run.steps) noteSeen(stepSeen, stepModel(s.servedModels), rec.run.startedAt);
    const capStep = capValues(stepSeen);
    const ended = r.prMetrics.filter((m) => m.state !== "open");
    const prAt = (m: PrMetrics) => m.timings.endedAt ?? m.generatedAt;
    const modelSeen = new Map<string, string>();
    const methodSeen = new Map<string, string>();
    for (const m of ended) {
      noteSeen(modelSeen, prModel(m), prAt(m));
      noteSeen(methodSeen, prMethod(m), prAt(m));
    }
    const capModel = capValues(modelSeen);
    const capMethod = capValues(methodSeen);

    // Per run.
    for (const res of RUN_RESULTS) {
      runs.add(L(["result", res]));
      runDuration.observe(L(["result", res]), RUN_DURATION_BOUNDS);
    }
    ciWait.observe(L(), TIMING_BOUNDS);
    queueWait.observe(L(), TIMING_BOUNDS);
    for (const combo of combos([
      ["tag", TAGS],
      ["status", FINDING_STATUSES],
    ]))
      findings.add(L(...combo));
    questions.add(L());
    needsHuman.add(L());
    const stepModels = [...new Set([...stepSeen.keys()].map(capStep))].sort();
    for (const model of stepModels) {
      for (const role of STEP_ROLES) {
        for (const usage of USAGE) steps.add(L(["role", role], ["model", model], ["usage", usage]));
        for (const billed of BOOL) cost.add(L(["role", role], ["model", model], ["billed", billed]));
        for (const kind of TOKEN_KINDS) tokens.add(L(["role", role], ["model", model], ["kind", kind]));
      }
    }
    for (const rec of r.records) {
      const res = runResult(rec);
      runs.add(L(["result", res]), 1);
      runDuration.observe(L(["result", res]), RUN_DURATION_BOUNDS, rec.metrics.wallMs / 1000);
      const w = rec.run.waiting;
      if (w !== undefined) {
        const ci = seconds(w.headSeenAt, w.ciCompletedAt);
        if (ci !== undefined) ciWait.observe(L(), TIMING_BOUNDS, ci);
        const q = seconds(w.ciCompletedAt ?? w.headSeenAt, w.reviewStartedAt);
        if (q !== undefined) queueWait.observe(L(), TIMING_BOUNDS, q);
      }
      for (const s of rec.run.steps) {
        const model = capStep(stepModel(s.servedModels));
        const role = s.role;
        steps.add(L(["role", role], ["model", model], ["usage", s.usageComplete ? "complete" : "incomplete"]), 1);
        cost.add(L(["role", role], ["model", model], ["billed", s.usage.costIsBilled ? "true" : "false"]), s.usageComplete ? s.usage.costUsd : 0);
        tokens.add(L(["role", role], ["model", model], ["kind", "input"]), s.usage.input);
        tokens.add(L(["role", role], ["model", model], ["kind", "output"]), s.usage.output);
        tokens.add(L(["role", role], ["model", model], ["kind", "cache_read"]), s.usage.cacheRead);
        tokens.add(L(["role", role], ["model", model], ["kind", "cache_write"]), s.usage.cacheWrite);
      }
      for (const f of rec.findings) {
        const status = f.status !== "refuted" ? f.status : f.verdict?.verdict === "refuted" ? "refuted-verifier" : "refuted-grounding";
        findings.add(L(["tag", f.tag], ["status", status]), 1);
      }
      questions.add(L(), rec.questions.length);
      needsHuman.add(L(), rec.needsHuman.length);
    }

    // Per PR.
    prsOpen.set(L(), r.prMetrics.filter((m) => m.state === "open").length);
    for (const state of PR_STATES) {
      prRounds.observe(L(["state", state]), ROUNDS_BOUNDS);
      for (const t of timings) t.f.observe(L(["state", state]), TIMING_BOUNDS);
    }
    for (const usage of USAGE) prCost.observe(L(["usage", usage]), PR_COST_BOUNDS);
    turnaround.observe(L(), TIMING_BOUNDS);
    humanReview.observe(L(), TIMING_BOUNDS);
    for (const changed of BOOL) humanThreads.add(L(["changed", changed]));
    backToAuthor.add(L());
    const pairs = [...new Set(ended.map((m) => JSON.stringify([capModel(prModel(m)), capMethod(prMethod(m))])))].sort();
    for (const p of pairs) {
      const [model, method] = JSON.parse(p) as [string, string];
      for (const state of PR_STATES) prsClosed.add(L(["state", state], ["model", model], ["method", method]));
      for (const combo of combos([
        ["tag", TAGS],
        ["outcome", EXPORT_OUTCOMES],
        ["actor_role", EXPORT_ACTOR_ROLES],
      ]))
        outcomes.add(L(...combo, ["model", model], ["method", method]));
      for (const d of BOOL) missed.add(L(["dropped_nearby", d], ["model", model], ["method", method]));
    }
    const outcomesByPr = new Map(r.outcomes.map((o) => [o.prNumber, o]));
    for (const m of [...ended].sort((a, b) => a.prNumber - b.prNumber)) {
      const state = m.state as (typeof PR_STATES)[number];
      const model = capModel(prModel(m));
      const method = capMethod(prMethod(m));
      prsClosed.add(L(["state", state], ["model", model], ["method", method]), 1);
      prRounds.observe(L(["state", state]), ROUNDS_BOUNDS, m.rounds);
      prCost.observe(L(["usage", m.cost.complete ? "complete" : "incomplete"]), PR_COST_BOUNDS, m.cost.usd);
      for (const f of outcomesByPr.get(m.prNumber)?.findings ?? []) {
        outcomes.add(L(["tag", f.tag], ["outcome", f.outcome ?? "none"], ["actor_role", f.outcome === undefined ? "none" : (f.actorRole ?? "none")], ["model", model], ["method", method]), 1);
      }
      humanThreads.add(L(["changed", "true"]), m.humanThreads.changed);
      humanThreads.add(L(["changed", "false"]), m.humanThreads.total - m.humanThreads.changed);
      missed.add(L(["dropped_nearby", "true"], ["model", model], ["method", method]), m.missed.droppedNearby);
      missed.add(L(["dropped_nearby", "false"], ["model", model], ["method", method]), m.missed.count - m.missed.droppedNearby);
      for (const [i, [, key]] of TIMINGS.entries()) {
        const v = m.timings[key];
        if (v !== undefined) timings[i]!.f.observe(L(["state", state]), TIMING_BOUNDS, v / 1000);
      }
      for (const t of m.timings.authorTurnaroundMs) turnaround.observe(L(), TIMING_BOUNDS, t / 1000);
      if (m.state === "merged" && m.timings.humanReviewMs !== undefined) humanReview.observe(L(), TIMING_BOUNDS, m.timings.humanReviewMs / 1000);
      backToAuthor.add(L(), m.timings.backToAuthor);
    }
  }

  for (const h of [...(input.harvest ?? [])].sort((a, b) => (a.repo < b.repo ? -1 : 1))) {
    const L: Labels = [
      ["repo", h.repo],
      ["reviewer", input.reviewer],
    ];
    const ts = (iso: string) => Date.parse(iso) / 1000;
    if (h.lastSuccessAt !== undefined && Number.isFinite(ts(h.lastSuccessAt))) health.lastSuccess.set(L, ts(h.lastSuccessAt));
    if (Number.isFinite(ts(h.lastRunAt))) health.lastRun.set(L, ts(h.lastRunAt));
    health.duration.set(L, h.durationMs / 1000);
    health.refused.set(L, h.refusedArtifacts);
    health.errors.set(L, h.errors);
  }
  buildInfo.set([["version", input.version]], 1);

  const all = [
    runs,
    steps,
    cost,
    tokens,
    runDuration,
    ciWait,
    queueWait,
    findings,
    questions,
    needsHuman,
    prsClosed,
    prsOpen,
    prRounds,
    prCost,
    outcomes,
    humanThreads,
    missed,
    ...timings.slice(0, 3).map((t) => t.f),
    turnaround,
    humanReview,
    timings[3]!.f,
    timings[4]!.f,
    backToAuthor,
    health.lastSuccess,
    health.lastRun,
    health.duration,
    health.refused,
    health.errors,
    buildInfo,
  ];
  return all.map((f) => f.f);
}

/** The earliest stored record's time: the start time of every cumulative point (O-5 "Delivery constraints"). */
export function metricsStartTime(input: MetricsInput): string | undefined {
  const times = input.repos.flatMap((r) => [...r.records.map((x) => x.run.startedAt), ...r.prMetrics.map((m) => m.timings.readyAt ?? m.generatedAt)]);
  const valid = times.filter((t) => Number.isFinite(Date.parse(t)));
  return valid.length === 0 ? undefined : valid.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a));
}

/** Series in the families: one per sample, `bounds + 3` per histogram label set. */
export function seriesCount(families: readonly MetricFamily[]): number {
  return families.reduce((n, f) => n + f.samples.length + f.histograms.reduce((m, h) => m + h.bounds.length + 3, 0), 0);
}

// ---- OpenMetrics text ----------------------------------------------------------------

function escapeLabel(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function labelText(labels: Labels, extra?: readonly [string, string]): string {
  const all = extra === undefined ? labels : [...labels, extra];
  return all.length === 0 ? "" : `{${all.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(",")}}`;
}

/** A number as OpenMetrics writes it: integers plainly, others rounded to 9 decimals. */
export function formatNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 1e9) / 1e9);
}

function formatBound(b: number): string {
  return Number.isInteger(b) ? `${b}.0` : String(b);
}

/** OpenMetrics 1.0 text, ending in `# EOF`, no timestamps. */
export function renderOpenMetrics(families: readonly MetricFamily[]): string {
  const out: string[] = [];
  for (const f of families) {
    if (f.samples.length === 0 && f.histograms.length === 0) continue;
    out.push(`# TYPE ${f.name} ${f.type}`);
    if (f.unit !== undefined) out.push(`# UNIT ${f.name} ${f.unit}`);
    out.push(`# HELP ${f.name} ${f.help.replace(/\\/g, "\\\\").replace(/\n/g, "\\n")}`);
    const suffix = f.type === "counter" ? "_total" : "";
    for (const s of f.samples) out.push(`${f.name}${suffix}${labelText(s.labels)} ${formatNumber(s.value)}`);
    for (const h of f.histograms) {
      let cumulative = 0;
      h.bounds.forEach((b, i) => {
        cumulative += h.bucketCounts[i]!;
        out.push(`${f.name}_bucket${labelText(h.labels, ["le", formatBound(b)])} ${cumulative}`);
      });
      out.push(`${f.name}_bucket${labelText(h.labels, ["le", "+Inf"])} ${h.count}`);
      out.push(`${f.name}_count${labelText(h.labels)} ${h.count}`);
      out.push(`${f.name}_sum${labelText(h.labels)} ${formatNumber(h.sum)}`);
    }
  }
  out.push("# EOF");
  return `${out.join("\n")}\n`;
}

// ---- OTLP/HTTP JSON ------------------------------------------------------------------

export interface OtlpResource {
  /** `service.namespace`: the organization. */
  namespace?: string;
  /** `service.instance.id`: the reports repository, or `workstation`. */
  instance: string;
}

const nanos = (iso: string): string => `${BigInt(Date.parse(iso)) * 1_000_000n}`;
const attrs = (labels: Labels) => labels.map(([key, value]) => ({ key, value: { stringValue: value } }));

/**
 * The families as an OTLP `ExportMetricsServiceRequest` in its JSON
 * encoding (O-5 "Delivery constraints"): cumulative temporality, every
 * point's start time the earliest stored record's, its time the export's.
 * Counters are monotonic sums, gauges gauges, histograms explicit-bucket
 * histograms with O-5's bounds. Counts are integers, cost and times
 * doubles.
 */
export function renderOtlpJson(families: readonly MetricFamily[], o: { resource: OtlpResource; startTime: string; time: string; version: string }): unknown {
  const startTimeUnixNano = nanos(o.startTime);
  const timeUnixNano = nanos(o.time);
  const point = (s: Sample, f: MetricFamily) => ({
    attributes: attrs(s.labels),
    startTimeUnixNano,
    timeUnixNano,
    ...(Number.isInteger(s.value) && f.unit === undefined ? { asInt: String(s.value) } : { asDouble: s.value }),
  });
  const metrics = families
    .filter((f) => f.samples.length > 0 || f.histograms.length > 0)
    .map((f) => {
      const base = { name: f.otel.name, unit: f.otel.unit, description: f.help };
      if (f.type === "counter") return { ...base, sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints: f.samples.map((s) => point(s, f)) } };
      if (f.type === "gauge") return { ...base, gauge: { dataPoints: f.samples.map((s) => point(s, f)) } };
      return {
        ...base,
        histogram: {
          aggregationTemporality: 2,
          dataPoints: f.histograms.map((h) => ({
            attributes: attrs(h.labels),
            startTimeUnixNano,
            timeUnixNano,
            count: String(h.count),
            sum: h.sum,
            bucketCounts: h.bucketCounts.map(String),
            explicitBounds: [...h.bounds],
          })),
        },
      };
    });
  const resource = [
    { key: "service.name", value: { stringValue: "review-bot-harvest" } },
    ...(o.resource.namespace === undefined ? [] : [{ key: "service.namespace", value: { stringValue: o.resource.namespace } }]),
    { key: "service.instance.id", value: { stringValue: o.resource.instance } },
  ];
  return { resourceMetrics: [{ resource: { attributes: resource }, scopeMetrics: [{ scope: { name: "review-bot", version: o.version }, metrics }] }] };
}
