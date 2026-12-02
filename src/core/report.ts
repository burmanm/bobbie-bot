/**
 * The Loop A report (R-3 step 4, E-3 "Online", O-1 "Aggregates"): weekly
 * aggregates per repository, computed from the stored per-PR metrics records
 * and finding outcomes alone, as typed JSON in the shared report envelope
 * (`kind: "report"`) and as Markdown rendered from it. Pure: the caller reads
 * the store.
 *
 * Definitions, where E-3 and O-1 leave a choice:
 *
 * - **Week**: the ISO week (Monday 00:00 UTC) of the PR's merge or close
 *   (`timings.endedAt`). Open PRs are in no week, because their numbers still
 *   change; they count only in the repository's "open now" line. A closed PR
 *   without an end time counts as `undated`. `since` keeps the PRs that ended
 *   in or after the ISO week it falls in, so the first week is whole.
 * - **p50 / p90**: nearest rank, so each is an observed value.
 * - **Rounds to pass**: `rounds` of merged PRs. Closed-unmerged PRs are
 *   counted, and left out of rounds to pass and of the timings.
 * - **Outcome shares**: of the published findings with an outcome (`fixed`,
 *   `wrong`, `intentional`, `not-worth-it`, `unlabelled`), so the five add to
 *   1; findings whose thread was still open when the PR ended are counted as
 *   `open` and are in no share. All actors count (L-8's maintainer-only rule
 *   is for the learn job's thresholds, not for the report).
 * - **Cost per PR**: over every ended PR of the group; **per Important**: the
 *   group's cost over its published Important findings. A group with a PR
 *   whose cost is incomplete (`cost.complete` false) has a lower bound, and
 *   says how many PRs that was.
 * - **Nothing to fix**: a PR the bot reviewed (`rounds` ≥ 1) on which it
 *   published no Important and no Nit finding; pre-existing findings are not
 *   the PR's to fix.
 * - **By model / by method**: a PR's served models (reviewer and verifier
 *   together) sorted and joined with `+`, and its method-skill hash (first 12
 *   characters) when its runs share one, else `mixed`; O-5 uses the same
 *   keys.
 *
 * Every string from the store (served models, hashes, missed-finding paths,
 * which come from PR threads) is untrusted: the Markdown shows it only as a
 * code span (H-51). The repository and reviewer names are rendered the same
 * way. The output has no clock: `generatedAt` is the newest stored record's,
 * so rebuilding from the same store gives the same bytes.
 */
import { Type, type Static } from "typebox";
import { codeSpan } from "./markdown.ts";
import type { PrOutcomes } from "./outcomes.ts";
import type { PrMetrics } from "./pr-metrics.ts";
import { RUN_RECORD_TOOL } from "./run-record.ts";

export const REPORT_SCHEMA_VERSION = 1;
/** Missed findings listed per week in the Markdown; the JSON lists all (at most 100 per PR). */
const MARKDOWN_MISSED_PER_WEEK = 50;
/** Characters of a store string shown in the Markdown. */
const MAX_SHOWN = 120;
const DAY = 86_400_000;

const Count = Type.Integer({ minimum: 0 });
const Num = Type.Number({ minimum: 0 });
const Share = Type.Number({ minimum: 0, maximum: 1 });
const IsoDate = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });

export const Stat = Type.Object({ n: Count, p50: Type.Optional(Num), p90: Type.Optional(Num) }, { additionalProperties: false });
export type Stat = Static<typeof Stat>;

export const Aggregate = Type.Object(
  {
    prs: Type.Object({ merged: Count, closed: Count }, { additionalProperties: false }),
    runs: Type.Object({ total: Count, published: Count, skipped: Count, failed: Count, quiet: Count }, { additionalProperties: false }),
    rounds: Count,
    /** Merged PRs only. */
    roundsToPass: Stat,
    cost: Type.Object(
      {
        usd: Num,
        perPr: Type.Optional(Num),
        perPrStat: Stat,
        perImportant: Type.Optional(Num),
        /** PRs whose cost is a lower bound (steps with no usage reported). */
        prsIncomplete: Count,
        prsNotBilled: Count,
      },
      { additionalProperties: false },
    ),
    findings: Type.Object({ important: Count, nit: Count, preExisting: Count, perRound: Type.Optional(Num) }, { additionalProperties: false }),
    important: Type.Object({ published: Count, fixed: Count }, { additionalProperties: false }),
    outcomes: Type.Object(
      { fixed: Count, wrong: Count, intentional: Count, notWorthIt: Count, unlabelled: Count, open: Count },
      { additionalProperties: false },
    ),
    /** Of the findings with an outcome; absent when there are none. */
    shares: Type.Object(
      {
        fixed: Type.Optional(Share),
        wrong: Type.Optional(Share),
        intentional: Type.Optional(Share),
        notWorthIt: Type.Optional(Share),
        unlabelled: Type.Optional(Share),
      },
      { additionalProperties: false },
    ),
    nothingToFix: Type.Object({ prs: Count, reviewed: Count, share: Type.Optional(Share) }, { additionalProperties: false }),
    missed: Type.Object({ count: Count, droppedNearby: Count, perPr: Type.Optional(Num) }, { additionalProperties: false }),
    humanThreads: Type.Object({ total: Count, changed: Count }, { additionalProperties: false }),
    /** Merged PRs only; author turnaround has one value per round. */
    timingsMs: Type.Object(
      {
        timeToFirstBotReview: Stat,
        botPhase: Stat,
        timeToHumanRequest: Stat,
        authorTurnaround: Stat,
        humanReview: Stat,
        timeToFirstHumanReview: Stat,
        total: Stat,
      },
      { additionalProperties: false },
    ),
    backToAuthor: Count,
  },
  { additionalProperties: false },
);
export type Aggregate = Static<typeof Aggregate>;

export const ReportGroup = Type.Object({ key: Type.String(), aggregate: Aggregate }, { additionalProperties: false });
export type ReportGroup = Static<typeof ReportGroup>;

export const MissedEntry = Type.Object(
  {
    prNumber: Type.Integer({ minimum: 1 }),
    path: Type.String(),
    startLine: Type.Optional(Type.Integer({ minimum: 1 })),
    endLine: Type.Optional(Type.Integer({ minimum: 1 })),
    droppedNearby: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type MissedEntry = Static<typeof MissedEntry>;

export const ReportWeek = Type.Object(
  {
    /** ISO week, e.g. 2026-W47. */
    week: Type.String({ pattern: "^\\d{4}-W\\d{2}$" }),
    /** Its Monday. */
    start: IsoDate,
    all: Aggregate,
    byModel: Type.Array(ReportGroup),
    byMethod: Type.Array(ReportGroup),
    missed: Type.Array(MissedEntry),
  },
  { additionalProperties: false },
);
export type ReportWeek = Static<typeof ReportWeek>;

/**
 * R-10 shadow outcomes per rule (Q-77): ended PRs of the period that a rule
 * would have merged, and what followed; open ones are counted apart.
 */
export const AutoMergeShadow = Type.Object(
  {
    /** PRs with at least one verdict (ended in the period, or open). */
    prsWithVerdict: Count,
    rules: Type.Array(
      Type.Object(
        {
          rule: Type.String(),
          level: Type.String(),
          mode: Type.String(),
          /** Ended PRs it would have merged. */
          wouldHaveMerged: Count,
          clean: Count,
          changesRequested: Count,
          peopleThreads: Count,
          pushedAfter: Count,
          reverted: Count,
          /** Open PRs it would have merged: what follows is not known yet. */
          open: Count,
          /** Ended PRs it would have merged that were not clean, ascending (at most 50). */
          notClean: Type.Array(Type.Integer({ minimum: 1 })),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type AutoMergeShadow = Static<typeof AutoMergeShadow>;

export const RepoReport = Type.Object(
  {
    repo: Type.String(),
    /** PRs still open: in no week. */
    open: Type.Object({ prs: Count, findingsPublished: Count, threadsOpen: Count }, { additionalProperties: false }),
    /** Ended PRs without an end time. */
    undated: Count,
    /** Every week of the report together. */
    all: Aggregate,
    weeks: Type.Array(ReportWeek),
    /** R-10: present when any PR recorded an auto-merge verdict. */
    autoMerge: Type.Optional(AutoMergeShadow),
  },
  { additionalProperties: false },
);
export type RepoReport = Static<typeof RepoReport>;

/** The Loop A report, in the shared report envelope (maintenance-agents §6). */
export const LoopReport = Type.Object(
  {
    tool: Type.Literal(RUN_RECORD_TOOL),
    toolVersion: Type.String(),
    /** The repositories, comma-separated (the envelope has one field). */
    repo: Type.String(),
    /** The newest `generatedAt` of the records read: the data's time, not the report's. */
    generatedAt: Type.String(),
    kind: Type.Literal("report"),
    schemaVersion: Type.Literal(REPORT_SCHEMA_VERSION),
    /** The reviewer, `<name>` of `ai-review/<name>`. */
    name: Type.String(),
    /** The Monday of the first week included. */
    since: Type.Optional(IsoDate),
    repos: Type.Array(RepoReport),
  },
  { additionalProperties: false },
);
export type LoopReport = Static<typeof LoopReport>;

export interface ReportInput {
  name: string;
  toolVersion: string;
  /** An ISO date or time; the report starts at the Monday of its ISO week. */
  since?: string;
  repos: ReadonlyArray<{ repo: string; metrics: readonly PrMetrics[]; outcomes: readonly PrOutcomes[] }>;
}

// ---- computing ---------------------------------------------------------------

interface Pr {
  m: PrMetrics;
  o: PrOutcomes["metrics"] | undefined;
}

/** ISO week of a time: label and Monday. */
export function isoWeek(t: number): { week: string; start: string } {
  const d = new Date(t);
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY;
  const year = new Date(monday + 3 * DAY).getUTCFullYear(); // the Thursday's year
  const jan4 = Date.UTC(year, 0, 4);
  const week1 = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY;
  const n = 1 + Math.round((monday - week1) / (7 * DAY));
  return { week: `${year}-W${String(n).padStart(2, "0")}`, start: new Date(monday).toISOString().slice(0, 10) };
}

/** Nearest-rank percentiles. */
export function stat(values: readonly number[]): Stat {
  if (values.length === 0) return { n: 0 };
  const v = [...values].sort((a, b) => a - b);
  const at = (p: number) => v[Math.max(0, Math.ceil(p * v.length) - 1)]!;
  return { n: v.length, p50: at(0.5), p90: at(0.9) };
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const ratio = (a: number, b: number) => (b > 0 ? r6(a / b) : undefined);

function setDefined<T extends object>(o: T, k: keyof T, v: T[keyof T] | undefined): void {
  if (v !== undefined) o[k] = v;
}

export function aggregate(prs: readonly Pr[]): Aggregate {
  const merged = prs.filter((p) => p.m.state === "merged");
  const sum = (f: (p: Pr) => number, list: readonly Pr[] = prs) => list.reduce((a, p) => a + f(p), 0);
  const usd = r6(sum((p) => p.m.cost.usd));
  const important = sum((p) => p.m.important.published);
  const rounds = sum((p) => p.m.rounds);
  const findings = {
    important: sum((p) => p.m.botComments.findings.important),
    nit: sum((p) => p.m.botComments.findings.nit),
    preExisting: sum((p) => p.m.botComments.findings.preExisting),
  };
  const o = (k: keyof PrOutcomes["metrics"]) => sum((p) => p.o?.[k] ?? 0);
  const outcomes = { fixed: o("fixed"), wrong: o("wrong"), intentional: o("intentional"), notWorthIt: o("notWorthIt"), unlabelled: o("unlabelled"), open: o("open") };
  const decided = outcomes.fixed + outcomes.wrong + outcomes.intentional + outcomes.notWorthIt + outcomes.unlabelled;
  const reviewed = prs.filter((p) => p.m.rounds > 0);
  const missed = sum((p) => p.m.missed.count);
  const timing = (f: (t: PrMetrics["timings"]) => number | undefined) =>
    stat(merged.map((p) => f(p.m.timings)).filter((x): x is number => x !== undefined));

  const cost: Aggregate["cost"] = {
    usd,
    perPrStat: stat(prs.map((p) => p.m.cost.usd)),
    prsIncomplete: prs.filter((p) => !p.m.cost.complete).length,
    prsNotBilled: prs.filter((p) => !p.m.cost.billed).length,
  };
  setDefined(cost, "perPr", ratio(usd, prs.length));
  setDefined(cost, "perImportant", ratio(usd, important));
  const shares: Aggregate["shares"] = {};
  setDefined(shares, "fixed", ratio(outcomes.fixed, decided));
  setDefined(shares, "wrong", ratio(outcomes.wrong, decided));
  setDefined(shares, "intentional", ratio(outcomes.intentional, decided));
  setDefined(shares, "notWorthIt", ratio(outcomes.notWorthIt, decided));
  setDefined(shares, "unlabelled", ratio(outcomes.unlabelled, decided));
  const nothing = reviewed.filter((p) => p.m.botComments.findings.important === 0 && p.m.botComments.findings.nit === 0).length;
  const nothingToFix: Aggregate["nothingToFix"] = { prs: nothing, reviewed: reviewed.length };
  setDefined(nothingToFix, "share", ratio(nothing, reviewed.length));
  const missedOut: Aggregate["missed"] = { count: missed, droppedNearby: sum((p) => p.m.missed.droppedNearby) };
  setDefined(missedOut, "perPr", ratio(missed, prs.length));
  const findingsOut: Aggregate["findings"] = { ...findings };
  setDefined(findingsOut, "perRound", ratio(findings.important + findings.nit + findings.preExisting, rounds));

  return {
    prs: { merged: merged.length, closed: prs.length - merged.length },
    runs: {
      total: sum((p) => p.m.runs.total),
      published: sum((p) => p.m.runs.published),
      skipped: sum((p) => p.m.runs.skipped),
      failed: sum((p) => p.m.runs.failed),
      quiet: sum((p) => p.m.runs.quiet),
    },
    rounds,
    roundsToPass: stat(merged.map((p) => p.m.rounds)),
    cost,
    findings: findingsOut,
    important: { published: important, fixed: sum((p) => p.m.important.fixed) },
    outcomes,
    shares,
    nothingToFix,
    missed: missedOut,
    humanThreads: { total: sum((p) => p.m.humanThreads.total), changed: sum((p) => p.m.humanThreads.changed) },
    timingsMs: {
      timeToFirstBotReview: timing((t) => t.timeToFirstBotReviewMs),
      botPhase: timing((t) => t.botPhaseMs),
      timeToHumanRequest: timing((t) => t.timeToHumanRequestMs),
      authorTurnaround: stat(merged.flatMap((p) => p.m.timings.authorTurnaroundMs)),
      humanReview: timing((t) => t.humanReviewMs),
      timeToFirstHumanReview: timing((t) => t.timeToFirstHumanReviewMs),
      total: timing((t) => t.totalMs),
    },
    backToAuthor: sum((p) => p.m.timings.backToAuthor, merged),
  };
}

/** O-5's per-PR `model` key. */
export function modelKey(m: PrMetrics): string {
  return m.servedModels.length === 0 ? "none" : [...m.servedModels].sort().join("+");
}

/** O-5's per-PR `method` key. */
export function methodKey(m: PrMetrics): string {
  return m.methodSkillHashes.length === 0 ? "none" : m.methodSkillHashes.length === 1 ? m.methodSkillHashes[0]!.slice(0, 12) : "mixed";
}

function groups(prs: readonly Pr[], key: (m: PrMetrics) => string): ReportGroup[] {
  const by = new Map<string, Pr[]>();
  for (const p of prs) {
    const k = key(p.m);
    by.set(k, [...(by.get(k) ?? []), p]);
  }
  return [...by.keys()].sort().map((k) => ({ key: k, aggregate: aggregate(by.get(k)!) }));
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function buildReport(input: ReportInput): LoopReport {
  if (input.since !== undefined && Number.isNaN(Date.parse(input.since))) throw new Error(`invalid since: ${JSON.stringify(input.since)}`);
  const sinceStart = input.since === undefined ? undefined : isoWeek(Date.parse(input.since)).start;
  const sinceMs = sinceStart === undefined ? -Infinity : Date.parse(`${sinceStart}T00:00:00Z`);
  let newest = 0;
  const seen = (t: string) => {
    const n = Date.parse(t);
    if (Number.isFinite(n) && n > newest) newest = n;
  };

  const repos: RepoReport[] = [];
  for (const r of [...input.repos].sort((a, b) => cmp(a.repo, b.repo))) {
    const outcomes = new Map(r.outcomes.map((o) => [o.prNumber, o]));
    for (const o of r.outcomes) seen(o.generatedAt);
    const open = { prs: 0, findingsPublished: 0, threadsOpen: 0 };
    let undated = 0;
    const shadowOpen: PrMetrics[] = [];
    const byWeek = new Map<string, { start: string; prs: Pr[] }>();
    for (const m of [...r.metrics].sort((a, b) => a.prNumber - b.prNumber)) {
      seen(m.generatedAt);
      if (m.state === "open") {
        if (m.autoMerge !== undefined) shadowOpen.push(m);
        open.prs++;
        open.findingsPublished += m.botComments.findings.important + m.botComments.findings.nit + m.botComments.findings.preExisting;
        open.threadsOpen += m.open;
        continue;
      }
      const end = m.timings.endedAt === undefined ? NaN : Date.parse(m.timings.endedAt);
      if (Number.isNaN(end)) {
        undated++;
        continue;
      }
      if (end < sinceMs) continue;
      const w = isoWeek(end);
      const entry = byWeek.get(w.week) ?? { start: w.start, prs: [] };
      entry.prs.push({ m, o: outcomes.get(m.prNumber)?.metrics });
      byWeek.set(w.week, entry);
    }
    const weeks: ReportWeek[] = [...byWeek.keys()].sort().map((week) => {
      const { start, prs } = byWeek.get(week)!;
      return {
        week,
        start,
        all: aggregate(prs),
        byModel: groups(prs, modelKey),
        byMethod: groups(prs, methodKey),
        missed: prs.flatMap((p) => p.m.missed.locations.map((l) => ({ prNumber: p.m.prNumber, ...l }))),
      };
    });
    const all = [...byWeek.values()].flatMap((w) => w.prs);
    const repoReport: RepoReport = { repo: r.repo, open, undated, all: aggregate(all), weeks };
    const shadow = autoMergeShadow(all.map((p) => p.m), shadowOpen);
    if (shadow !== undefined) repoReport.autoMerge = shadow;
    repos.push(repoReport);
  }

  const report: LoopReport = {
    tool: RUN_RECORD_TOOL,
    toolVersion: input.toolVersion,
    repo: repos.map((r) => r.repo).join(","),
    generatedAt: new Date(newest).toISOString(),
    kind: "report",
    schemaVersion: REPORT_SCHEMA_VERSION,
    name: input.name,
    repos,
  };
  if (sinceStart !== undefined) report.since = sinceStart;
  return report;
}

/** R-10 shadow outcomes per rule (Q-77); undefined when no PR has a verdict. */
export function autoMergeShadow(ended: readonly PrMetrics[], open: readonly PrMetrics[]): AutoMergeShadow | undefined {
  const withVerdict = [...ended, ...open].filter((m) => m.autoMerge !== undefined);
  if (withVerdict.length === 0) return undefined;
  const rules = new Map<string, AutoMergeShadow["rules"][number]>();
  const entry = (m: PrMetrics) => {
    const f = m.autoMerge!.first!;
    const key = JSON.stringify([f.level, f.rule]);
    const e = rules.get(key) ?? { rule: f.rule, level: f.level, mode: f.mode, wouldHaveMerged: 0, clean: 0, changesRequested: 0, peopleThreads: 0, pushedAfter: 0, reverted: 0, open: 0, notClean: [] };
    rules.set(key, e);
    return e;
  };
  for (const m of [...ended].sort((a, b) => a.prNumber - b.prNumber)) {
    const a = m.autoMerge;
    if (a?.first === undefined || a.followed === undefined) continue;
    const e = entry(m);
    e.wouldHaveMerged++;
    if (a.clean === true) e.clean++;
    else if (e.notClean.length < 50) e.notClean.push(m.prNumber);
    if (a.followed.changesRequested > 0) e.changesRequested++;
    if (a.followed.peopleThreads > 0) e.peopleThreads++;
    if (a.followed.pushes > 0) e.pushedAfter++;
    if (a.followed.reverted) e.reverted++;
  }
  for (const m of open) if (m.autoMerge?.first !== undefined) entry(m).open++;
  return { prsWithVerdict: withVerdict.length, rules: [...rules.values()].sort((a, b) => cmp(a.level, b.level) || cmp(a.rule, b.rule)) };
}

// ---- Markdown ------------------------------------------------------------------

/** A store string as one inert code span, safe in a table cell (H-51). */
export function untrustedCell(s: string): string {
  const cut = s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN)}…` : s;
  // GitHub splits a table row at a pipe even inside a code span.
  return codeSpan(cut.replace(/\|/g, "¦"));
}

const DASH = "–";

export function formatMs(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function formatUsd(usd: number | undefined, lowerBound: boolean): string {
  if (usd === undefined) return DASH;
  return `${lowerBound ? "≥" : ""}${usd < 1 ? usd.toFixed(3) : usd.toFixed(2)} USD`;
}

const pct = (share: number | undefined) => (share === undefined ? DASH : `${Math.round(share * 100)}%`);
const num = (n: number | undefined) => (n === undefined ? DASH : String(Math.round(n * 100) / 100));
const pair = (s: Stat, f: (n: number) => string) => (s.n === 0 ? DASH : `${f(s.p50!)} / ${f(s.p90!)}`);

function row(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

export function markdownTable(head: readonly string[], rows: ReadonlyArray<readonly string[]>): string[] {
  return [row(head), row(head.map(() => "---")), ...rows.map(row), ""];
}

function weeklyCells(a: Aggregate): string[] {
  const low = a.cost.prsIncomplete > 0;
  return [
    String(a.prs.merged),
    String(a.prs.closed),
    pair(a.roundsToPass, String),
    formatUsd(a.cost.perPr, low),
    formatUsd(a.cost.perImportant, low),
    num(a.findings.perRound),
    a.nothingToFix.reviewed === 0 ? DASH : `${pct(a.nothingToFix.share)} (${a.nothingToFix.prs} of ${a.nothingToFix.reviewed})`,
    num(a.missed.perPr),
  ];
}

function outcomeCells(a: Aggregate): string[] {
  const o = a.outcomes;
  const c = (n: number, s: number | undefined) => (s === undefined ? String(n) : `${pct(s)} (${n})`);
  return [
    c(o.fixed, a.shares.fixed),
    c(o.wrong, a.shares.wrong),
    c(o.intentional, a.shares.intentional),
    c(o.notWorthIt, a.shares.notWorthIt),
    c(o.unlabelled, a.shares.unlabelled),
    String(o.open),
    `${a.important.fixed} of ${a.important.published}`,
  ];
}

function timingCells(a: Aggregate): string[] {
  const t = a.timingsMs;
  return [
    pair(t.timeToFirstBotReview, formatMs),
    pair(t.botPhase, formatMs),
    pair(t.timeToHumanRequest, formatMs),
    pair(t.authorTurnaround, formatMs),
    pair(t.humanReview, formatMs),
    pair(t.timeToFirstHumanReview, formatMs),
    pair(t.total, formatMs),
    String(a.backToAuthor),
  ];
}

function groupCells(a: Aggregate): string[] {
  const low = a.cost.prsIncomplete > 0;
  return [
    String(a.prs.merged + a.prs.closed),
    pair(a.roundsToPass, String),
    formatUsd(a.cost.perPr, low),
    pct(a.shares.fixed),
    pct(a.nothingToFix.share),
    num(a.missed.perPr),
  ];
}

function lines(start: number | undefined, end: number | undefined): string {
  if (start === undefined) return "whole file";
  return end === undefined || end === start ? `line ${start}` : `lines ${start}–${end}`;
}

export function renderReportMarkdown(r: LoopReport): string {
  const out: string[] = [
    `# review-bot report: ${untrustedCell(`ai-review/${r.name}`)}`,
    "",
    `Data as of ${r.generatedAt}, rebuilt from the store alone${r.since === undefined ? "" : `, weeks from ${r.since}`}. ` +
      "Weeks are ISO weeks (UTC) of the PR's merge or close; open PRs are in no week. " +
      "p50 / p90 are nearest-rank. Outcome shares are of the findings with an outcome; open threads are in no share. " +
      "Rounds to pass and timings are of merged PRs. ≥ marks a cost that is a lower bound: some step reported no usage.",
    "",
  ];
  if (r.repos.length === 0) out.push("No repositories in the store for this reviewer.", "");
  for (const repo of r.repos) {
    out.push(`## ${untrustedCell(repo.repo)}`, "");
    out.push(
      `Open now: ${repo.open.prs} PR(s), ${repo.open.findingsPublished} published finding(s), ${repo.open.threadsOpen} thread(s) open.` +
        (repo.undated > 0 ? ` ${repo.undated} ended PR(s) without an end time are left out.` : ""),
      "",
    );
    if (repo.autoMerge !== undefined) {
      out.push(
        "### Auto-merge rules, shadow (R-10)",
        "",
        `${repo.autoMerge.prsWithVerdict} PR(s) with a verdict. For each rule, the ended PRs it would have merged and what followed the first eligible verdict; clean is no change request, no person's thread and no revert. Nothing was merged by these verdicts.`,
        "",
      );
      out.push(
        ...markdownTable(
          ["Rule", "Mode", "Would have merged", "Clean", "Changes requested", "People's threads", "Pushed after", "Reverted", "Open", "Not clean"],
          repo.autoMerge.rules.map((x) => [
            untrustedCell(`${x.level}:${x.rule}`),
            untrustedCell(x.mode),
            String(x.wouldHaveMerged),
            String(x.clean),
            String(x.changesRequested),
            String(x.peopleThreads),
            String(x.pushedAfter),
            String(x.reverted),
            String(x.open),
            x.notClean.length === 0 ? DASH : x.notClean.map((n) => `PR ${n}`).join(", "),
          ]),
        ),
      );
    }
    if (repo.weeks.length === 0) {
      out.push("No PR ended in the period.", "");
      continue;
    }
    const all = (cells: string[]) => ["All", ...cells];
    out.push("### Weekly", "");
    out.push(
      ...markdownTable(
        ["Week", "Merged", "Closed", "Rounds to pass p50 / p90", "Cost per PR", "Cost per Important", "Findings per round", "Nothing to fix", "Missed per PR"],
        [...repo.weeks.map((w) => [w.week, ...weeklyCells(w.all)]), all(weeklyCells(repo.all))],
      ),
    );
    out.push("### Outcomes", "");
    out.push(
      ...markdownTable(
        ["Week", "Fixed", "Wrong", "Intentional", "Not worth it", "Unlabelled", "Open", "Important fixed"],
        [...repo.weeks.map((w) => [w.week, ...outcomeCells(w.all)]), all(outcomeCells(repo.all))],
      ),
    );
    out.push("### Timings of merged PRs, p50 / p90", "");
    out.push(
      ...markdownTable(
        ["Week", "First bot review", "Bot phase", "To human request", "Author turnaround", "Human review", "To first human review", "Total", "Back to author"],
        [...repo.weeks.map((w) => [w.week, ...timingCells(w.all)]), all(timingCells(repo.all))],
      ),
    );
    const groupHead = ["PRs", "Rounds to pass p50 / p90", "Cost per PR", "Fixed share", "Nothing to fix", "Missed per PR"];
    out.push("### By served models", "");
    out.push(...markdownTable(["Week", "Models", ...groupHead], repo.weeks.flatMap((w) => w.byModel.map((g) => [w.week, untrustedCell(g.key), ...groupCells(g.aggregate)]))));
    out.push("### By method-skill hash", "");
    out.push(...markdownTable(["Week", "Method", ...groupHead], repo.weeks.flatMap((w) => w.byMethod.map((g) => [w.week, untrustedCell(g.key), ...groupCells(g.aggregate)]))));
    const missedWeeks = repo.weeks.filter((w) => w.missed.length > 0);
    if (missedWeeks.length > 0) {
      out.push("### Missed findings", "", "Human threads that led to a change where the bot published no finding nearby.", "");
      for (const w of missedWeeks) {
        for (const m of w.missed.slice(0, MARKDOWN_MISSED_PER_WEEK)) {
          out.push(`- ${w.week}, PR ${m.prNumber}: ${untrustedCell(m.path)}, ${lines(m.startLine, m.endLine)}${m.droppedNearby ? ", the bot had dropped a finding there" : ""}`);
        }
        if (w.missed.length > MARKDOWN_MISSED_PER_WEEK) out.push(`- ${w.week}: ${w.missed.length - MARKDOWN_MISSED_PER_WEEK} more in the JSON`);
      }
      out.push("");
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}
