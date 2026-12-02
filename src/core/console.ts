/**
 * The review console's data (R-8 step 1, O-1, A-7): a read-only view of what
 * the store already holds, rebuilt from it alone. Pure: no clock, no
 * network; the same store gives the same bytes.
 *
 * - Per repository, the Loop A report (R-3 step 4): the same JSON
 *   `review-bot report --format json` writes, so every number of the report
 *   is in the console.
 * - Per PR: its metrics record (O-1), its outcome counts, its runs (when,
 *   which head, conclusion, findings by tag, cost, models, the auto-merge
 *   verdict of R-10), its findings with their outcomes, and a timeline of
 *   what happened in time order.
 *
 * Strings that came from a PR, the model or a reply (finding titles, paths,
 * reasons, summaries) are kept as they are here; the pages escape them
 * (step 2, H-51).
 */
import type { OutcomeCounts, PrOutcomes } from "./outcomes.ts";
import type { PrMetrics } from "./pr-metrics.ts";
import { buildReport, type LoopReport } from "./report.ts";
import { RUN_RECORD_TOOL, type RunRecord } from "./run-record.ts";

export const CONSOLE_SCHEMA_VERSION = 1;

export interface ConsoleInput {
  name: string;
  toolVersion: string;
  /** As `report --since`: the report's weeks start at its Monday. PRs are all shown. */
  since?: string;
  repos: ReadonlyArray<{ repo: string; metrics: readonly PrMetrics[]; outcomes: readonly PrOutcomes[]; records: readonly RunRecord[] }>;
}

export interface ConsoleRun {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  headSha: string;
  trigger: string;
  scope: string;
  round: number;
  conclusion: string;
  skipKind?: string;
  /** The check's summary as written (it can quote PR text). */
  summary: string;
  findings: number;
  published: { important: number; nit: number; preExisting: number };
  costUsd: number;
  /** False when a step reported no usage: the cost is a lower bound. */
  costComplete: boolean;
  models: string[];
  autoMerge?: { eligible: boolean; rule?: string; mode?: string; blockers: string[]; guardsChecked: number; guardsMatched: string[] };
}

export interface ConsoleFinding {
  runId: string;
  title: string;
  tag: string;
  category: string;
  path: string;
  startLine: number;
  endLine: number;
  status: string;
  statusReason?: string;
  outcome?: string;
  signal?: string;
  actorRole?: string;
  reason?: string;
  decidedAt?: string;
}

export const TIMELINE_KINDS = ["ready", "run", "bot-review", "verdict", "would-merge", "outcome", "human-request", "ended"] as const;
export type TimelineKind = (typeof TIMELINE_KINDS)[number];

export interface ConsoleEvent {
  at: string;
  kind: TimelineKind;
  /** Built from checked parts by this module. */
  text: string;
  /** From the PR, the model or a reply: shown escaped. */
  detail?: string;
}

export interface ConsolePr {
  number: number;
  /** From the metrics record; `unknown` when the store has runs but no metrics yet. */
  state: "open" | "merged" | "closed" | "unknown";
  metrics?: PrMetrics;
  outcomes?: OutcomeCounts;
  runs: ConsoleRun[];
  findings: ConsoleFinding[];
  timeline: ConsoleEvent[];
}

export interface ConsoleRepo {
  repo: string;
  prs: ConsolePr[];
}

export interface ConsoleData {
  tool: typeof RUN_RECORD_TOOL;
  toolVersion: string;
  kind: "console";
  schemaVersion: typeof CONSOLE_SCHEMA_VERSION;
  name: string;
  /** The newest data time in the store (the report's), never the clock's. */
  generatedAt: string;
  report: LoopReport;
  orgs: Array<{ owner: string; repos: string[] }>;
  repos: ConsoleRepo[];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const ms = (t: string) => Date.parse(t);
const short = (sha: string) => sha.slice(0, 7);
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

function consoleRun(r: RunRecord): ConsoleRun {
  const live = r.findings.filter((f) => f.status === "published");
  const run: ConsoleRun = {
    runId: r.run.runId,
    startedAt: r.run.startedAt,
    headSha: r.run.headSha,
    trigger: r.run.trigger,
    scope: r.run.scope,
    round: r.run.round,
    conclusion: r.run.result.checkConclusion,
    summary: r.run.result.summary,
    findings: r.findings.length,
    published: {
      important: live.filter((f) => f.tag === "important").length,
      nit: live.filter((f) => f.tag === "nit").length,
      preExisting: live.filter((f) => f.tag === "pre-existing").length,
    },
    costUsd: r6(r.metrics.costUsd),
    costComplete: r.metrics.stepsWithIncompleteUsage === 0,
    models: [...new Set(r.run.steps.flatMap((s) => s.servedModels))].sort(),
  };
  if (r.run.finishedAt !== undefined) run.finishedAt = r.run.finishedAt;
  if (r.run.result.skipKind !== undefined) run.skipKind = r.run.result.skipKind;
  const v = r.run.autoMerge;
  if (v !== undefined) {
    run.autoMerge = {
      eligible: v.eligible,
      blockers: v.blockers,
      guardsChecked: v.guards.checked,
      guardsMatched: v.guards.matched.map((g) => g.id),
      ...(v.rule === undefined ? {} : { rule: v.rule.id, mode: v.rule.mode }),
    };
  }
  return run;
}

function consoleFindings(records: readonly RunRecord[], outcomes: PrOutcomes | undefined): ConsoleFinding[] {
  const byFingerprint = new Map((outcomes?.findings ?? []).map((o) => [o.fingerprint, o]));
  const out: ConsoleFinding[] = [];
  for (const r of records) {
    for (const f of r.findings) {
      const loc = f.locations[0];
      const c: ConsoleFinding = {
        runId: r.run.runId,
        title: f.title,
        tag: f.tag,
        category: f.category,
        path: loc?.path ?? "",
        startLine: loc?.startLine ?? 0,
        endLine: loc?.endLine ?? 0,
        status: f.status,
      };
      if (f.statusReason !== undefined) c.statusReason = f.statusReason;
      const o = f.status === "published" ? byFingerprint.get(f.fingerprint) : undefined;
      if (o?.outcome !== undefined) c.outcome = o.outcome;
      if (o?.signal !== undefined) c.signal = o.signal;
      if (o?.actorRole !== undefined) c.actorRole = o.actorRole;
      if (o?.reason !== undefined) c.reason = o.reason;
      if (o?.at !== undefined) c.decidedAt = o.at;
      out.push(c);
    }
  }
  return out;
}

const KIND_ORDER = new Map(TIMELINE_KINDS.map((k, i) => [k, i]));

function timeline(m: PrMetrics | undefined, runs: readonly ConsoleRun[], outcomes: PrOutcomes | undefined): ConsoleEvent[] {
  const ev: ConsoleEvent[] = [];
  const t = m?.timings;
  if (t?.readyAt !== undefined) ev.push({ at: t.readyAt, kind: "ready", text: "Ready for review" });
  for (const r of runs) {
    const at = r.finishedAt ?? r.startedAt;
    const p = r.published;
    const what = r.skipKind !== undefined ? `skipped (${r.skipKind})` : `${r.conclusion}: ${p.important} important, ${p.nit} nit, ${p.preExisting} pre-existing published`;
    ev.push({ at, kind: "run", text: `Run ${r.runId} on ${short(r.headSha)}, round ${r.round}, ${r.scope}: ${what}` });
    if (r.autoMerge !== undefined) {
      ev.push({
        at,
        kind: "verdict",
        text: r.autoMerge.eligible
          ? `Auto-merge verdict on ${short(r.headSha)}: eligible under rule ${r.autoMerge.rule ?? "?"} (${r.autoMerge.mode ?? "shadow"})`
          : `Auto-merge verdict on ${short(r.headSha)}: not eligible`,
        ...(r.autoMerge.eligible || r.autoMerge.blockers.length === 0 ? {} : { detail: r.autoMerge.blockers.join("; ") }),
      });
    }
  }
  if (t?.firstBotReviewAt !== undefined) ev.push({ at: t.firstBotReviewAt, kind: "bot-review", text: "First bot review" });
  const first = m?.autoMerge?.first;
  if (first !== undefined) ev.push({ at: first.at, kind: "would-merge", text: `A rule would have merged it: ${first.level}:${first.rule} (${first.mode})` });
  for (const o of outcomes?.findings ?? []) {
    if (o.outcome === undefined || o.at === undefined) continue;
    ev.push({
      at: o.at,
      kind: "outcome",
      text: `Finding at ${o.anchor.path}:${o.anchor.startLine} ${o.outcome}${o.actorRole === undefined ? "" : ` (${o.actorRole})`}`,
      ...(o.reason === undefined ? {} : { detail: o.reason }),
    });
  }
  if (t?.humanRequestAt !== undefined) ev.push({ at: t.humanRequestAt, kind: "human-request", text: `Handed to people (${t.humanRequestBy === "label" ? "label" : "review request"})` });
  if (t?.endedAt !== undefined && m !== undefined) {
    const extra = m.autoMerge?.followed?.reverted === true ? ", later reverted" : "";
    ev.push({ at: t.endedAt, kind: "ended", text: `${m.state === "merged" ? "Merged" : "Closed"}${extra}` });
  }
  return ev
    .filter((e) => !Number.isNaN(ms(e.at)))
    .sort((a, b) => ms(a.at) - ms(b.at) || KIND_ORDER.get(a.kind)! - KIND_ORDER.get(b.kind)! || cmp(a.text, b.text) || cmp(a.detail ?? "", b.detail ?? ""));
}

const byRunTime = (a: RunRecord, b: RunRecord) => ms(a.run.startedAt) - ms(b.run.startedAt) || cmp(a.run.runId, b.run.runId);

/** The console's data (R-8 step 1). */
export function buildConsole(input: ConsoleInput): ConsoleData {
  const report = buildReport({ name: input.name, toolVersion: input.toolVersion, ...(input.since === undefined ? {} : { since: input.since }), repos: input.repos });
  let newest = Date.parse(report.generatedAt) || 0;
  const repos: ConsoleRepo[] = [];
  for (const r of [...input.repos].sort((a, b) => cmp(a.repo, b.repo))) {
    const metrics = new Map(r.metrics.map((m) => [m.prNumber, m]));
    const outcomes = new Map(r.outcomes.map((o) => [o.prNumber, o]));
    const records = new Map<number, RunRecord[]>();
    for (const rec of r.records) {
      const t = Date.parse(rec.generatedAt);
      if (Number.isFinite(t) && t > newest) newest = t;
      records.set(rec.run.prNumber, [...(records.get(rec.run.prNumber) ?? []), rec]);
    }
    const numbers = [...new Set([...metrics.keys(), ...outcomes.keys(), ...records.keys()])].filter((n) => n >= 1).sort((a, b) => a - b);
    const prs = numbers.map((n): ConsolePr => {
      const m = metrics.get(n);
      const o = outcomes.get(n);
      const recs = [...(records.get(n) ?? [])].sort(byRunTime);
      const runs = recs.map(consoleRun);
      const pr: ConsolePr = { number: n, state: m?.state ?? "unknown", runs, findings: consoleFindings(recs, o), timeline: timeline(m, runs, o) };
      if (m !== undefined) pr.metrics = m;
      if (o !== undefined) pr.outcomes = o.metrics;
      return pr;
    });
    repos.push({ repo: r.repo, prs });
  }
  const owners = new Map<string, string[]>();
  for (const r of repos) {
    const owner = r.repo.slice(0, r.repo.indexOf("/"));
    owners.set(owner, [...(owners.get(owner) ?? []), r.repo]);
  }
  return {
    tool: RUN_RECORD_TOOL,
    toolVersion: input.toolVersion,
    kind: "console",
    schemaVersion: CONSOLE_SCHEMA_VERSION,
    name: input.name,
    generatedAt: new Date(newest).toISOString(),
    report,
    orgs: [...owners.keys()].sort(cmp).map((owner) => ({ owner, repos: owners.get(owner)! })),
    repos,
  };
}
