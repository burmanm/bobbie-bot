/**
 * Per-PR metrics record (O-1 "Per PR" and "Per PR, timings"), computed by the
 * harvest job (O-2) from the PR's run records, its finding outcomes (L-2),
 * its review threads and its timeline. Pure: the harvest supplies the inputs.
 *
 * Definitions, where O-1 leaves a choice:
 *
 * - **Runs**: every run record of the PR. *Published*: the run posted
 *   something (a review, an inline comment or a reply). *Skipped*: the check
 *   completed `skipped` (gate records included). *Failed*: `neutral` with
 *   nothing posted. *Quiet*: `success` with nothing posted.
 * - **Rounds**: the bot's reviews on the PR's timeline that a run record
 *   lists (a run that only replied is not a round).
 * - **Cost**: the sum over all runs. Steps with incomplete usage (an ACP
 *   agent that reports none, a timed-out call) count as 0 in the sum, so the
 *   record says how many there were and `complete` is false: such a cost is
 *   a lower bound, never a measured 0 (R-3 step 3).
 * - **Human threads**: review threads whose root is not by a Bot. *Changed*:
 *   the flagged lines changed since (GitHub `isOutdated`), the same signal
 *   as a finding's `fixed`.
 * - **Missed findings** (L-2 "missed issue"): a changed human thread where
 *   no finding the bot published, on any run, is on the same file within
 *   `MISSED_TOLERANCE` lines of it (a file-level comment: anywhere in the
 *   file). Lines are compared as written: the human comment's original lines
 *   against the finding's lines at the head the bot reviewed, so a large
 *   edit between the two can shift them. `droppedNearby` marks a miss where
 *   the bot had proposed a finding there and dropped it (verifier,
 *   grounding, cap), the most useful kind for L-3.
 * - **Timings**: PR ready (opened, or the first ready-for-review of a PR
 *   opened as draft) → first bot review → human-approval request (the first
 *   `humanLabel` label, else the first review request to a person or team,
 *   Q-18) → merge or close. Draft time is left out of every duration.
 *   *Author turnaround*: from each bot review to the next push of another
 *   head, the earliest of: a force push, a commit dated after the review, a
 *   run record of another head first seen after it. Commit dates are
 *   written by the author, so this is an estimate. *Back to author*: human
 *   reviews requesting changes after the human-approval request.
 *
 * - **Auto-merge shadow** (R-10, Q-77): the first run whose verdict was
 *   eligible is when a rule would have merged the PR. After it: reviews by
 *   people other than the author requesting changes, review threads people
 *   opened, new heads pushed, and a revert. *Clean*: none of the first two
 *   and no revert.
 *
 * Not per person (O-4): logins are used to tell people from bots and the
 * author from reviewers, and are not stored.
 */
import { Type, type Static } from "typebox";
import type { FindingOutcome, ReviewThread, ThreadAuthor } from "./outcomes.ts";
import { RUN_RECORD_TOOL, type RunRecord } from "./run-record.ts";

export const PR_METRICS_SCHEMA_VERSION = 1;
/** Lines between a human comment and a bot finding that still count as "the same location". */
export const MISSED_TOLERANCE = 3;
export const DEFAULT_HUMAN_LABEL = "review/human";
const MAX_MISSED_LISTED = 100;

const Count = Type.Integer({ minimum: 0 });
const Ms = Type.Integer({ minimum: 0 });
const Time = Type.String();

export const PrMetrics = Type.Object(
  {
    tool: Type.Literal(RUN_RECORD_TOOL),
    toolVersion: Type.String(),
    repo: Type.String(),
    generatedAt: Type.String(),
    kind: Type.Literal("pr-metrics"),
    schemaVersion: Type.Literal(PR_METRICS_SCHEMA_VERSION),
    prNumber: Type.Integer({ minimum: 1 }),
    state: Type.Enum(["open", "merged", "closed"] as const),
    runs: Type.Object({ total: Count, published: Count, skipped: Count, failed: Count, quiet: Count }),
    rounds: Count,
    cost: Type.Object({
      /** Sum over all runs; a lower bound when `complete` is false. */
      usd: Type.Number({ minimum: 0 }),
      /** The part from steps whose usage is complete. */
      usdCompleteStepsOnly: Type.Number({ minimum: 0 }),
      stepsWithIncompleteUsage: Count,
      complete: Type.Boolean(),
      /** Every step's cost is the provider's billed amount, not a catalog estimate. */
      billed: Type.Boolean(),
    }),
    /** Distinct served models and method-skill hashes over the runs, for aggregates (O-1). */
    servedModels: Type.Array(Type.String()),
    methodSkillHashes: Type.Array(Type.String()),
    botComments: Type.Object({
      findings: Type.Object({ important: Count, nit: Count, preExisting: Count }),
      replies: Count,
    }),
    important: Type.Object({ published: Count, fixed: Count }),
    rejectedByPeople: Type.Object({ wrong: Count, intentional: Count, notWorthIt: Count }),
    unlabelled: Count,
    /** Published findings with no outcome yet (thread open). */
    open: Count,
    humanThreads: Type.Object({ total: Count, changed: Count }),
    missed: Type.Object({
      count: Count,
      droppedNearby: Count,
      /** Up to 100, in thread order. */
      locations: Type.Array(
        Type.Object(
          { path: Type.String(), startLine: Type.Optional(Type.Integer({ minimum: 1 })), endLine: Type.Optional(Type.Integer({ minimum: 1 })), droppedNearby: Type.Boolean() },
          { additionalProperties: false },
        ),
      ),
    }),
    /**
     * R-10 shadow outcome: when a run's verdict said a rule would have merged
     * the PR, what followed (Q-77). Absent when no run recorded a verdict.
     */
    autoMerge: Type.Optional(
      Type.Object(
        {
          /** Runs with a verdict, and of those, eligible. */
          verdicts: Count,
          eligible: Count,
          wouldHaveMerged: Type.Boolean(),
          /** The first eligible verdict: when, for which head, under which rule. */
          first: Type.Optional(
            Type.Object(
              { at: Time, headSha: Type.String(), rule: Type.String(), level: Type.String(), mode: Type.String() },
              { additionalProperties: false },
            ),
          ),
          /** After it: people's reviews requesting changes, people's new review threads, new heads pushed, a revert. */
          followed: Type.Optional(
            Type.Object({ changesRequested: Count, peopleThreads: Count, pushes: Count, reverted: Type.Boolean() }, { additionalProperties: false }),
          ),
          /** Would have merged, and no change request, no person's thread and no revert followed. */
          clean: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    ),
    timings: Type.Object(
      {
        readyAt: Type.Optional(Time),
        firstBotReviewAt: Type.Optional(Time),
        humanRequestAt: Type.Optional(Time),
        humanRequestBy: Type.Optional(Type.Enum(["label", "review-request"] as const)),
        endedAt: Type.Optional(Time),
        timeToFirstBotReviewMs: Type.Optional(Ms),
        botPhaseMs: Type.Optional(Ms),
        timeToHumanRequestMs: Type.Optional(Ms),
        authorTurnaroundMs: Type.Array(Ms),
        humanReviewMs: Type.Optional(Ms),
        timeToFirstHumanReviewMs: Type.Optional(Ms),
        backToAuthor: Count,
        totalMs: Type.Optional(Ms),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type PrMetrics = Static<typeof PrMetrics>;

/** One event of a PR's timeline as the harvest reads it. */
export type TimelineEvent =
  | { kind: "ready" | "draft" | "closed" | "reopened" | "merged"; at: string }
  | { kind: "labeled"; at: string; label: string }
  /** `reviewer`: GitHub type of the requested reviewer: User, Team, Bot, Mannequin. */
  | { kind: "review-requested"; at: string; reviewer: string }
  /** `state`: APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED, PENDING. */
  | { kind: "review"; at: string; id: string; author: ThreadAuthor; state: string }
  /** A commit added to the PR, at its committer date. */
  | { kind: "commit"; at: string; sha: string }
  | { kind: "force-push"; at: string; sha?: string }
  /** R-10: a merged PR of the same repository reverted this one (GitHub's revert: `Reverts <repo>#<n>`). */
  | { kind: "reverted"; at: string; by: number };

export interface PullTimeline {
  author: string;
  state: "open" | "merged" | "closed";
  createdAt: string;
  isDraft: boolean;
  mergedAt?: string;
  closedAt?: string;
  /** In any order; sorted here. */
  events: TimelineEvent[];
}

export interface PrMetricsInput {
  repo: string;
  prNumber: number;
  toolVersion: string;
  generatedAt: string;
  records: readonly RunRecord[];
  outcomes: readonly FindingOutcome[];
  threads: readonly ReviewThread[];
  timeline: PullTimeline;
  /** Q-18: the label that hands the PR to people. */
  humanLabel?: string;
}

const ms = (t: string): number => Date.parse(t);

/** Milliseconds from `from` to `to` outside the draft intervals; undefined when either end is missing or reversed. */
function activeMs(from: string | undefined, to: string | undefined, drafts: Array<[number, number]>): number | undefined {
  if (from === undefined || to === undefined) return undefined;
  const a = ms(from);
  const b = ms(to);
  if (!(b >= a)) return undefined;
  let out = b - a;
  for (const [s, e] of drafts) out -= Math.max(0, Math.min(b, e) - Math.max(a, s));
  return Math.max(0, Math.round(out));
}

/** Opened as draft: the first draft toggle is "ready", or there is none and the PR is a draft now. */
function openedAsDraft(t: PullTimeline, events: readonly TimelineEvent[]): boolean {
  const first = events.find((e) => e.kind === "ready" || e.kind === "draft");
  return first !== undefined ? first.kind === "ready" : t.isDraft;
}

/** Draft intervals [start, end); the last is open-ended (Infinity) while the PR is a draft. */
function draftIntervals(t: PullTimeline, events: readonly TimelineEvent[]): Array<[number, number]> {
  let start: number | undefined = openedAsDraft(t, events) ? ms(t.createdAt) : undefined;
  const out: Array<[number, number]> = [];
  for (const e of events) {
    if (e.kind === "draft" && start === undefined) start = ms(e.at);
    else if (e.kind === "ready" && start !== undefined) {
      out.push([start, ms(e.at)]);
      start = undefined;
    }
  }
  if (start !== undefined) out.push([start, Infinity]);
  return out;
}

function overlaps(a: { startLine?: number; endLine?: number }, b: { startLine: number; endLine: number }): boolean {
  if (a.startLine === undefined || a.endLine === undefined) return true; // file-level comment: anywhere in the file
  return a.startLine <= b.endLine + MISSED_TOLERANCE && b.startLine <= a.endLine + MISSED_TOLERANCE;
}

export function prMetrics(i: PrMetricsInput): PrMetrics {
  const humanLabel = i.humanLabel ?? DEFAULT_HUMAN_LABEL;
  const records = [...i.records];
  const ids = new Set(records.flatMap((r) => r.run.result.publishedCommentIds));
  const events = [...i.timeline.events].sort((a, b) => ms(a.at) - ms(b.at));
  const drafts = draftIntervals(i.timeline, events);
  const isPerson = (a: ThreadAuthor) => a.type !== "Bot";

  // Runs and cost (records).
  const runs = { total: records.length, published: 0, skipped: 0, failed: 0, quiet: 0 };
  let usd = 0;
  let usdComplete = 0;
  let incomplete = 0;
  let billed = true;
  const models = new Set<string>();
  const hashes = new Set<string>();
  for (const r of records) {
    const posted = r.run.result.publishedCommentIds.length > 0;
    if (posted) runs.published++;
    else if (r.run.result.checkConclusion === "skipped") runs.skipped++;
    else if (r.run.result.checkConclusion === "neutral") runs.failed++;
    else runs.quiet++;
    usd += r.metrics.costUsd;
    usdComplete += r.metrics.costUsdCompleteStepsOnly;
    incomplete += r.metrics.stepsWithIncompleteUsage;
    for (const s of r.run.steps) {
      if (!s.usage.costIsBilled) billed = false;
      for (const m of s.servedModels) models.add(m);
    }
    if (r.run.versions.methodSkillHash !== "") hashes.add(r.run.versions.methodSkillHash);
  }

  // Bot comments (records, threads).
  const byFingerprint = new Map<string, string>();
  for (const r of records) for (const f of r.findings) if (f.status === "published") byFingerprint.set(f.fingerprint, f.tag);
  const tagCount = (t: string) => [...byFingerprint.values()].filter((x) => x === t).length;
  let replies = 0;
  for (const t of i.threads) for (const c of t.comments.slice(1)) if (c.author.type === "Bot" && ids.has(c.id)) replies++;

  // Outcomes.
  const outcome = (o: string) => i.outcomes.filter((f) => f.outcome === o).length;
  const important = i.outcomes.filter((f) => f.tag === "important");

  // Human threads and missed findings.
  const published = records.flatMap((r) => r.findings.filter((f) => f.status === "published").flatMap((f) => f.locations));
  const dropped = records.flatMap((r) => r.findings.filter((f) => f.status !== "published").flatMap((f) => f.locations));
  const humanThreads = { total: 0, changed: 0 };
  const missed: PrMetrics["missed"] = { count: 0, droppedNearby: 0, locations: [] };
  for (const t of i.threads) {
    const root = t.comments[0];
    if (root === undefined || !isPerson(root.author)) continue;
    humanThreads.total++;
    if (!t.outdated) continue;
    humanThreads.changed++;
    const loc = t.location;
    if (loc === undefined) continue; // a thread without a file cannot be matched; not counted as missed
    const near = (l: { path: string; startLine: number; endLine: number }) => l.path === loc.path && overlaps(loc, l);
    if (published.some(near)) continue;
    const wasDropped = dropped.some(near);
    missed.count++;
    if (wasDropped) missed.droppedNearby++;
    if (missed.locations.length < MAX_MISSED_LISTED) {
      const entry: PrMetrics["missed"]["locations"][number] = { path: loc.path, droppedNearby: wasDropped };
      if (loc.startLine !== undefined) entry.startLine = loc.startLine;
      if (loc.endLine !== undefined) entry.endLine = loc.endLine;
      missed.locations.push(entry);
    }
  }

  // Timings.
  const tl = i.timeline;
  const readyAt = openedAsDraft(tl, events) ? events.find((e) => e.kind === "ready")?.at : tl.createdAt;
  const botReviews = events.filter((e): e is Extract<TimelineEvent, { kind: "review" }> => e.kind === "review" && e.author.type === "Bot" && ids.has(e.id));
  const firstBotReviewAt = botReviews[0]?.at;
  const label = events.find((e) => e.kind === "labeled" && e.label === humanLabel);
  const request = events.find((e) => e.kind === "review-requested" && (e.reviewer === "User" || e.reviewer === "Team"));
  const humanRequest = label !== undefined ? { at: label.at, by: "label" as const } : request !== undefined ? { at: request.at, by: "review-request" as const } : undefined;
  const endedAt = tl.state === "merged" ? tl.mergedAt : tl.state === "closed" ? tl.closedAt : undefined;
  const humanReviews = events.filter(
    (e): e is Extract<TimelineEvent, { kind: "review" }> => e.kind === "review" && isPerson(e.author) && e.author.login !== tl.author && e.state !== "PENDING",
  );
  const afterRequest = humanRequest === undefined ? [] : humanReviews.filter((e) => ms(e.at) >= ms(humanRequest.at));

  // Pushes: candidate times of a new head.
  const pushTimes = (afterMs: number, head: string | undefined): number[] => {
    const out: number[] = [];
    for (const e of events) {
      if (e.kind === "force-push" && ms(e.at) > afterMs) out.push(ms(e.at));
      if (e.kind === "commit" && e.sha !== head && ms(e.at) > afterMs) out.push(ms(e.at));
    }
    for (const r of records) {
      const seen = ms(r.run.waiting?.headSeenAt ?? r.run.startedAt);
      if (r.run.headSha !== head && seen > afterMs) out.push(seen);
    }
    return out;
  };
  const turnaround: number[] = [];
  for (const rv of botReviews) {
    const head = records.find((r) => r.run.result.publishedCommentIds.includes(rv.id))?.run.headSha;
    const next = pushTimes(ms(rv.at), head);
    if (next.length === 0) continue;
    const d = activeMs(rv.at, new Date(Math.min(...next)).toISOString(), drafts);
    if (d !== undefined) turnaround.push(d);
  }

  const timings: PrMetrics["timings"] = { authorTurnaroundMs: turnaround, backToAuthor: afterRequest.filter((e) => e.state === "CHANGES_REQUESTED").length };
  const set = <K extends keyof PrMetrics["timings"]>(k: K, v: PrMetrics["timings"][K] | undefined) => {
    if (v !== undefined) timings[k] = v;
  };
  set("readyAt", readyAt);
  set("firstBotReviewAt", firstBotReviewAt);
  set("humanRequestAt", humanRequest?.at);
  set("humanRequestBy", humanRequest?.by);
  set("endedAt", endedAt);
  set("timeToFirstBotReviewMs", activeMs(readyAt, firstBotReviewAt, drafts));
  set("botPhaseMs", activeMs(firstBotReviewAt, humanRequest?.at, drafts));
  set("timeToHumanRequestMs", activeMs(readyAt, humanRequest?.at, drafts));
  set("humanReviewMs", tl.state === "merged" ? activeMs(humanRequest?.at, endedAt, drafts) : undefined);
  set("timeToFirstHumanReviewMs", activeMs(humanRequest?.at, afterRequest[0]?.at, drafts));
  set("totalMs", activeMs(readyAt, endedAt, drafts));

  // R-10 shadow outcome (Q-77): the first eligible verdict, and what followed it.
  let autoMerge: PrMetrics["autoMerge"];
  const withVerdict = records
    .filter((r) => r.run.autoMerge !== undefined)
    .sort((a, b) => ms(a.run.finishedAt ?? a.run.startedAt) - ms(b.run.finishedAt ?? b.run.startedAt));
  if (withVerdict.length > 0) {
    const eligible = withVerdict.filter((r) => r.run.autoMerge!.eligible);
    autoMerge = { verdicts: withVerdict.length, eligible: eligible.length, wouldHaveMerged: eligible.length > 0 };
    const first = eligible[0];
    if (first !== undefined) {
      const at = first.run.finishedAt ?? first.run.startedAt;
      const t = ms(at);
      const v = first.run.autoMerge!;
      const followed = {
        changesRequested: events.filter((e) => e.kind === "review" && isPerson(e.author) && e.author.login !== tl.author && e.state === "CHANGES_REQUESTED" && ms(e.at) > t).length,
        peopleThreads: i.threads.filter((x) => x.comments[0] !== undefined && isPerson(x.comments[0].author) && ms(x.comments[0].createdAt) > t).length,
        pushes: new Set(pushTimes(t, first.run.headSha)).size,
        reverted: events.some((e) => e.kind === "reverted" && ms(e.at) > t),
      };
      autoMerge.first = { at, headSha: first.run.headSha, rule: v.rule?.id ?? "", level: v.rule?.level ?? "", mode: v.rule?.mode ?? "shadow" };
      autoMerge.followed = followed;
      autoMerge.clean = followed.changesRequested === 0 && followed.peopleThreads === 0 && !followed.reverted;
    }
  }

  return {
    tool: RUN_RECORD_TOOL,
    toolVersion: i.toolVersion,
    repo: i.repo,
    generatedAt: i.generatedAt,
    kind: "pr-metrics",
    schemaVersion: PR_METRICS_SCHEMA_VERSION,
    prNumber: i.prNumber,
    state: tl.state,
    runs,
    rounds: botReviews.length,
    cost: {
      usd: round6(usd),
      usdCompleteStepsOnly: round6(usdComplete),
      stepsWithIncompleteUsage: incomplete,
      complete: incomplete === 0,
      billed: billed && records.some((r) => r.run.steps.length > 0),
    },
    servedModels: [...models].sort(),
    methodSkillHashes: [...hashes].sort(),
    botComments: { findings: { important: tagCount("important"), nit: tagCount("nit"), preExisting: tagCount("pre-existing") }, replies },
    important: { published: important.length, fixed: important.filter((f) => f.outcome === "fixed").length },
    rejectedByPeople: { wrong: outcome("wrong"), intentional: outcome("intentional"), notWorthIt: outcome("not-worth-it") },
    unlabelled: outcome("unlabelled"),
    open: i.outcomes.filter((f) => f.outcome === undefined).length,
    humanThreads,
    missed,
    ...(autoMerge === undefined ? {} : { autoMerge }),
    timings,
  };
}

/** Sums of floats differ in the last bits by order; six decimals keep the stored record stable. */
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
