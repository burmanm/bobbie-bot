/**
 * The harvest job (A-7, L-1, O-2): deterministic, no model. It copies run
 * records out of workflow artifacts into the store, then reads the review
 * threads of every PR it touched or that was still open, and stores each
 * PR's finding outcomes (L-2).
 *
 * It runs from the default branch and never executes anything from a PR or
 * an artifact: archives are read in memory, JSON is parsed and validated.
 *
 * Which artifacts count. Any workflow in the repository can upload an
 * artifact of any name, a fork PR's `pull_request` workflow included, so a
 * name proves nothing. An artifact is harvested only when its workflow run is
 * of the review workflow file (`--workflow`) and was started by an event
 * that runs the base branch's copy of that file: `pull_request_target`,
 * `workflow_run`, `status`, `schedule`, `workflow_dispatch` (C-2). A PR that
 * edits the review workflow runs its copy under `pull_request`, which is
 * refused. Inside an accepted archive, a record must name this repository
 * and, in a review job's archive, the PR the artifact name gives.
 *
 * Per PR it stores the finding outcomes (L-2) and the metrics record (O-1,
 * R-3 step 3), computed from the run records, the review threads and the
 * PR's timeline.
 *
 * Progress. The next harvest lists artifacts from the newest one harvested
 * (`artifactsSince`, inclusive; storing is idempotent). An artifact that
 * could not be read holds the cursor at its time, so it is tried again.
 * PRs open at the last read stay in `openPrs` and are read again; ended PRs
 * an auto-merge rule would have merged stay in `watchPrs` for
 * `SHADOW_WATCH_DAYS`, so a revert is seen (R-10).
 */
import { Value } from "typebox/value";
import { BOT_VERSION, deriveOutcomes, prMetrics, prOutcomes, type PullTimeline, type ReviewThread, RunRecord, SavedScripts } from "../core/index.ts";
import { HARVEST_STATE_SCHEMA_VERSION, type HarvestState, type Store } from "../store/index.ts";
import { readZip } from "./zip.ts";

/** R-10 (Q-77): how long after it ended a PR a rule would have merged is read again for a revert. */
export const SHADOW_WATCH_DAYS = 14;

export interface ArtifactInfo {
  id: number;
  name: string;
  /** ISO time. */
  createdAt: string;
  expired: boolean;
  workflowRunId: number;
}

export interface WorkflowRunInfo {
  id: number;
  /** The workflow file, e.g. `.github/workflows/review-bot.yml`. */
  path: string;
  event: string;
}

export interface PullInfo {
  number: number;
  state: "open" | "closed";
  /** Login of the PR's author. */
  author: string;
  /** For the metrics record (O-1): state with merged, draft history, labels, review requests, reviews, pushes. */
  timeline: PullTimeline;
}

/** What the harvest reads from the code host. */
export interface HarvestSource {
  /** Artifacts created at or after `since` (all when undefined), in any order. */
  listArtifacts(since?: string): Promise<ArtifactInfo[]>;
  getWorkflowRun(id: number): Promise<WorkflowRunInfo>;
  downloadArtifact(id: number, maxBytes: number): Promise<Buffer>;
  /** The PR and its timeline. */
  getPull(n: number): Promise<PullInfo>;
  /** Every review thread of the PR, root first in each, with the root's location. */
  listReviewThreads(n: number): Promise<ReviewThread[]>;
}

/** C-2: events that run the base branch's copy of the review workflow. */
export const HARVEST_EVENTS = ["pull_request_target", "workflow_run", "status", "schedule", "workflow_dispatch"] as const;

export const DEFAULT_REVIEW_WORKFLOW = ".github/workflows/review-bot.yml";
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

export interface HarvestOptions {
  /** owner/name */
  repo: string;
  /** Reviewer name: `main` for `ai-review/main`. */
  name: string;
  store: Store;
  source: HarvestSource;
  /** The review workflow file whose artifacts count. */
  workflowPath?: string;
  /** Harvest artifacts from this time instead of the stored cursor. */
  since?: string;
  /** Read these PRs' outcomes as well. */
  prs?: number[];
  /** Q-18: the label that hands a PR to people (default `review/human`). */
  humanLabel?: string;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface HarvestReport {
  artifacts: { listed: number; harvested: number; refused: Array<{ name: string; reason: string }> };
  records: { read: number; stored: number };
  /** `changed`: the PR's outcomes or metrics record changed in the store. */
  prs: Array<{ number: number; state: "open" | "closed"; published: number; changed: boolean }>;
  /** Failures that leave work for the next harvest. */
  errors: string[];
  state: HarvestState;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The artifact names the reference workflow gives a reviewer's records; the PR number for a review job's. */
export function recordArtifact(name: string, reviewer: string): { kind: "gate" } | { kind: "review"; pr: number } | undefined {
  const m = new RegExp(`^review-bot-record-${escapeRe(reviewer)}-(?:(gate)|pr([1-9][0-9]{0,9}))-[0-9]+-[0-9]+$`).exec(name);
  if (!m) return undefined;
  return m[1] === "gate" ? { kind: "gate" } : { kind: "review", pr: Number(m[2]) };
}

const RECORD_ENTRY = /^(?:run-[^/]+\.json|[^/]+\/08-record\.json)$/;
const SCRIPTS_ENTRY = /^[^/]+\/scripts\.json$/;

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Run records (with saved scripts) from one artifact's archive. */
export function recordsFromArchive(zip: Buffer, repo: string, pr?: number): { records: Array<{ record: RunRecord; scripts?: SavedScripts }>; skipped: string[] } {
  const entries = readZip(zip, (n) => RECORD_ENTRY.test(n) || SCRIPTS_ENTRY.test(n));
  const scripts = new Map<string, SavedScripts>();
  const skipped: string[] = [];
  const parse = (name: string, data: Buffer): unknown => {
    try {
      return JSON.parse(data.toString("utf8"));
    } catch {
      skipped.push(`${name}: not JSON`);
      return undefined;
    }
  };
  for (const e of entries) {
    if (!SCRIPTS_ENTRY.test(e.name)) continue;
    const v = parse(e.name, e.data);
    if (Value.Check(SavedScripts, v)) scripts.set(e.name.split("/")[0]!, v);
    else if (v !== undefined) skipped.push(`${e.name}: not valid saved scripts`);
  }
  const records: Array<{ record: RunRecord; scripts?: SavedScripts }> = [];
  for (const e of entries) {
    if (!RECORD_ENTRY.test(e.name)) continue;
    const v = parse(e.name, e.data);
    if (v === undefined) continue;
    if (!Value.Check(RunRecord, v)) {
      skipped.push(`${e.name}: not a valid run record`);
      continue;
    }
    if (v.repo.toLowerCase() !== repo.toLowerCase()) {
      skipped.push(`${e.name}: record of another repository`);
      continue;
    }
    if (pr !== undefined && v.run.prNumber !== pr) {
      skipped.push(`${e.name}: record of PR ${v.run.prNumber} in the artifact of PR ${pr}`);
      continue;
    }
    const dir = e.name.includes("/") ? e.name.split("/")[0]! : undefined;
    const s = dir === undefined ? undefined : scripts.get(dir);
    records.push(s === undefined ? { record: v } : { record: v, scripts: s });
  }
  return { records, skipped };
}

export async function harvest(o: HarvestOptions): Promise<HarvestReport> {
  const log = o.log ?? (() => {});
  const now = o.now ?? (() => new Date());
  const workflowPath = o.workflowPath ?? DEFAULT_REVIEW_WORKFLOW;
  const botId = `ai-review/${o.name}`;
  const prior = await o.store.getHarvestState(o.repo);
  const since = o.since ?? prior?.artifactsSince;
  const report: HarvestReport = {
    artifacts: { listed: 0, harvested: 0, refused: [] },
    records: { read: 0, stored: 0 },
    prs: [],
    errors: [],
    state: { schemaVersion: HARVEST_STATE_SCHEMA_VERSION, openPrs: [] },
  };

  // 1. Artifacts, oldest first, so a failure holds the cursor at the right place.
  const listed = (await o.source.listArtifacts(since))
    .filter((a) => since === undefined || a.createdAt >= since)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id - b.id));
  const runs = new Map<number, Promise<WorkflowRunInfo>>();
  const touched = new Set<number>();
  let cursor = since;
  let held: string | undefined;
  for (const a of listed) {
    const kind = recordArtifact(a.name, o.name);
    if (kind === undefined) continue;
    report.artifacts.listed++;
    const advance = () => {
      if (held === undefined && (cursor === undefined || a.createdAt > cursor)) cursor = a.createdAt;
    };
    if (a.expired) {
      report.artifacts.refused.push({ name: a.name, reason: "expired" });
      advance();
      continue;
    }
    try {
      if (!runs.has(a.workflowRunId)) runs.set(a.workflowRunId, o.source.getWorkflowRun(a.workflowRunId));
      const run = await runs.get(a.workflowRunId)!;
      if (run.path !== workflowPath || !(HARVEST_EVENTS as readonly string[]).includes(run.event)) {
        report.artifacts.refused.push({ name: a.name, reason: `uploaded by ${run.path} on ${run.event}, not by ${workflowPath} on one of ${HARVEST_EVENTS.join(", ")}` });
        advance();
        continue;
      }
      const zip = await o.source.downloadArtifact(a.id, MAX_ARTIFACT_BYTES);
      const { records, skipped } = recordsFromArchive(zip, o.repo, kind.kind === "review" ? kind.pr : undefined);
      for (const s of skipped) log(`artifact ${a.name}: ${s}`);
      for (const r of records) {
        report.records.read++;
        const put = await o.store.putRunRecord(r.record, r.scripts);
        if (put.changed) report.records.stored++;
        touched.add(r.record.run.prNumber);
      }
      report.artifacts.harvested++;
      advance();
    } catch (e) {
      report.errors.push(`artifact ${a.name}: ${message(e)}`);
      if (held === undefined) held = a.createdAt;
    }
  }
  const nextSince = held ?? cursor;
  if (nextSince !== undefined) report.state.artifactsSince = nextSince;

  // 2. Outcomes and metrics of the PRs touched now, open last time, watched for a revert (R-10), or asked for.
  const nowMs = now().getTime();
  const watching = (prior?.watchPrs ?? []).filter((w) => Date.parse(w.until) > nowMs);
  const prs = [...new Set([...touched, ...(prior?.openPrs ?? []), ...watching.map((w) => w.number), ...(o.prs ?? [])])].sort((a, b) => a - b);
  const open = new Set<number>();
  const watch = new Map(watching.map((w) => [w.number, w.until]));
  for (const n of prs) {
    try {
      const records = await o.store.listRunRecords(o.repo, n);
      if (records.length === 0) {
        log(`PR ${n}: no run records of ${botId}; nothing to read`);
        continue;
      }
      const pull = await o.source.getPull(n);
      if (pull.state === "open") open.add(n);
      const threads = await o.source.listReviewThreads(n);
      const findings = deriveOutcomes({ botId, prAuthor: pull.author, records, threads });
      const generatedAt = now().toISOString();
      const put = await o.store.putOutcomes(prOutcomes({ repo: o.repo, prNumber: n, toolVersion: BOT_VERSION, generatedAt, findings }));
      const metrics = prMetrics({
        repo: o.repo,
        prNumber: n,
        toolVersion: BOT_VERSION,
        generatedAt,
        records,
        outcomes: findings,
        threads,
        timeline: pull.timeline,
        ...(o.humanLabel !== undefined ? { humanLabel: o.humanLabel } : {}),
      });
      const putMetrics = await o.store.putPrMetrics(metrics);
      // R-10 (Q-77): a PR a rule would have merged is read again for a while after it ended, so a revert is seen.
      const ended = metrics.timings.endedAt === undefined ? NaN : Date.parse(metrics.timings.endedAt);
      if (metrics.autoMerge?.wouldHaveMerged === true && pull.state !== "open" && !Number.isNaN(ended)) {
        const until = new Date(ended + SHADOW_WATCH_DAYS * 86_400_000).toISOString();
        if (Date.parse(until) > nowMs) watch.set(n, until);
        else watch.delete(n);
      }
      report.prs.push({ number: n, state: pull.state, published: findings.length, changed: put.changed || putMetrics.changed });
    } catch (e) {
      report.errors.push(`PR ${n}: ${message(e)}`);
      open.add(n); // read again next time
    }
  }
  report.state.openPrs = [...open].sort((a, b) => a - b);
  if (watch.size > 0) report.state.watchPrs = [...watch].map(([number, until]) => ({ number, until })).sort((a, b) => a.number - b.number);
  await o.store.putHarvestState(o.repo, report.state);
  return report;
}
