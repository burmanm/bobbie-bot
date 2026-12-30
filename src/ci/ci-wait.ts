/**
 * Waiting for CI (C-9): which checks a head SHA must pass before it is
 * reviewed, and where they stand. Opt-in per repository with `ci.require`
 * in `.review/review-bot.yaml` on the base branch (or the gate's inputs).
 *
 * `evaluateCi` is pure; `collectCi` reads the facts from GitHub. Only the
 * configured names are looked at: check runs, commit statuses and workflow
 * runs that are not required are ignored, and every `ai-review/*` check is
 * left out, so two reviewers never wait for each other. With `all` there are
 * no names: `evaluateAll` looks at everything that reported on the head.
 */
// Directly, not through pipeline/index.ts, which loads pi (F-7).
import { formatDuration, parseDuration } from "../pipeline/config.ts";
import type { Github } from "./github.ts";

export const CI_ON_FAILURE = ["skip", "review"] as const;
export type CiOnFailure = (typeof CI_ON_FAILURE)[number];

export interface CiWaitConfig {
  /** `off`, `all` (whatever reports on the head), `required` (base branch's required status checks), or names. */
  require: "off" | "all" | "required" | string[];
  onFailure: CiOnFailure;
  timeoutMs: number;
}

export const DEFAULT_CI_TIMEOUT_MS = 6 * 3_600_000;
export const DEFAULT_CI_WAIT: CiWaitConfig = { require: "off", onFailure: "skip", timeoutMs: DEFAULT_CI_TIMEOUT_MS };

/** Our own checks are never waited for (C-9: "minus every `ai-review/*` check"). */
export const OWN_CHECK_PREFIX = "ai-review/";

/** Conclusions that count as passed (C-9 gate table). */
const PASSED = new Set(["success", "skipped", "neutral"]);

/**
 * `ci.require` as text: `off`, `all`, `required`, or names separated by commas or
 * newlines. Throws on an empty list.
 */
export function parseCiRequire(text: string): CiWaitConfig["require"] {
  const t = text.trim();
  if (t === "" || t === "off") return "off";
  if (t === "required" || t === "all") return t;
  const names = [...new Set(t.split(/[,\n]/).map((n) => n.trim()).filter((n) => n !== ""))];
  if (names.length === 0) return "off";
  return names;
}

/** `ci.timeout`: "6h", "90m", "3600" (seconds) or a number of seconds. */
export function parseCiTimeout(v: string | number): number {
  const ms = typeof v === "number" ? Math.round(v * 1000) : parseDuration(v);
  if (ms === undefined || !(ms > 0)) throw new Error(`invalid ci.timeout: ${String(v)} (e.g. 6h, 90m)`);
  return ms;
}

export function describeCiConfig(c: CiWaitConfig): string {
  if (c.require === "off") return "off";
  const what = c.require === "all" ? "every check on the head" : c.require === "required" ? "the base branch's required checks" : c.require.join(", ");
  return `${what}; on failure ${c.onFailure}; timeout ${formatDuration(c.timeoutMs)}`;
}

// ---- facts ----------------------------------------------------------------

export interface CheckRunFact {
  name: string;
  status: string;
  conclusion: string | null;
  completedAt?: string;
  id?: number;
  /** The check suite; one per workflow run for GitHub Actions. */
  suiteId?: number;
  /** The output's summary, on `ai-review/*` runs only. */
  summary?: string;
}

export interface StatusFact {
  context: string;
  /** success, failure, error, pending */
  state: string;
  updatedAt?: string;
}

export interface WorkflowRunFact {
  id: number;
  /** The workflow's name. */
  name: string;
  status: string;
  conclusion: string | null;
  updatedAt?: string;
  /** The event that started it. */
  event?: string;
  /** The workflow's file. */
  path?: string;
  suiteId?: number;
}

export interface CiFacts {
  checkRuns: CheckRunFact[];
  statuses: StatusFact[];
  /** Read for `all`, else only when a name matched no check run and no status. */
  workflowRuns: WorkflowRunFact[];
}

export interface CiState {
  state: "passed" | "failed" | "pending";
  required: string[];
  passed: string[];
  failed: string[];
  /** Pending or not yet reported. */
  pending: string[];
  /** Passed names with no result that ran: every one was skipped or neutral. Absent when there is none. */
  notRun?: string[];
  /** `all` only: nothing has reported on this head and nothing is known to be due. The state is then `pending`. */
  absent?: true;
  /** Latest completion time among the required checks, once none is pending or one failed. */
  completedAt?: string;
}

type One = "passed" | "failed" | "pending";

function fromConclusion(status: string, conclusion: string | null): One {
  if (status !== "completed") return "pending";
  if (conclusion !== null && PASSED.has(conclusion)) return "passed";
  // A fork PR's run awaiting a maintainer's approval (C-9: the timeout covers it).
  if (conclusion === "action_required") return "pending";
  return "failed";
}

function fromStatus(state: string): One {
  if (state === "success") return "passed";
  if (state === "failure" || state === "error") return "failed";
  return "pending";
}

function later(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/** Names a fact list does not cover, so the workflow-runs API is only asked when needed. */
export function unmatchedNames(required: readonly string[], facts: Pick<CiFacts, "checkRuns" | "statuses">): string[] {
  return required.filter((n) => !facts.checkRuns.some((c) => c.name === n) && !facts.statuses.some((s) => s.context === n));
}

/**
 * Where the required checks stand on one SHA (C-9 gate table). A name may be
 * a check run, a status context or a workflow; every match counts. A name
 * with no match yet is pending. Any failure decides the whole as failed,
 * even while others are still pending.
 */
export function evaluateCi(required: readonly string[], facts: CiFacts): CiState {
  const names = [...new Set(required.filter((n) => !n.startsWith(OWN_CHECK_PREFIX)))];
  const out: CiState = { state: "passed", required: names, passed: [], failed: [], pending: [] };
  let completedAt: string | undefined;
  for (const name of names) {
    const results: One[] = [];
    let ran = false;
    for (const c of facts.checkRuns) {
      if (c.name !== name) continue;
      results.push(fromConclusion(c.status, c.conclusion));
      ran ||= c.conclusion === "success";
      if (c.status === "completed") completedAt = later(completedAt, c.completedAt);
    }
    for (const s of facts.statuses) {
      if (s.context !== name) continue;
      results.push(fromStatus(s.state));
      ran ||= s.state === "success";
      if (s.state !== "pending") completedAt = later(completedAt, s.updatedAt);
    }
    // Several runs of one workflow on a SHA (re-runs, push and pull_request): the newest decides.
    const run = facts.workflowRuns.filter((w) => w.name === name).sort((a, b) => b.id - a.id)[0];
    if (run !== undefined) {
      results.push(fromConclusion(run.status, run.conclusion));
      ran ||= run.conclusion === "success";
      if (run.status === "completed") completedAt = later(completedAt, run.updatedAt);
    }
    const r: One = results.length === 0 ? "pending" : results.includes("failed") ? "failed" : results.includes("pending") ? "pending" : "passed";
    out[r].push(name);
    if (r === "passed" && !ran) (out.notRun ??= []).push(name);
  }
  out.state = out.failed.length > 0 ? "failed" : out.pending.length > 0 ? "pending" : "passed";
  if (out.state !== "pending" && completedAt !== undefined) out.completedAt = completedAt;
  return out;
}

/** What `all` is called where names are listed. */
export const ALL_CHECKS = "all checks";

/** review-bot's own workflows, which run on the PR's head too: a job of theirs waiting for `all` would wait for itself. */
const OWN_WORKFLOW = /^\.github\/workflows\/review-bot[^/]*$/;
const onPrCode = (event: string | undefined) => event !== "pull_request_target";

/**
 * `require: all` (Q-104): everything that reported on the head must have
 * passed, and what is still running is waited for. No list to keep.
 *
 * - Check runs, commit statuses and workflow runs count, except
 *   `ai-review/*` and review-bot's own workflows. `required` (the branch's
 *   required checks) is waited for even before it reports.
 * - A workflow that ran more than once on the head for the same event (a
 *   re-trigger) counts by its newest run; one whose jobs were all skipped
 *   does not replace an earlier one.
 * - A workflow run counts itself, not only through its jobs: between two
 *   jobs none is running, and a run that could not start has none.
 *   `pull_request_target` runs count by their checks only: they run the
 *   base branch's code, and GitHub does not hold a failed start against
 *   the PR either.
 * - An app's empty check suite does not count: some apps leave one queued
 *   for ever.
 * - Nothing reported at all is pending, and `absent`. So is a check that
 *   reports later than everything else: it cannot be known here.
 */
export function evaluateAll(required: readonly string[], facts: CiFacts): CiState {
  const counted: WorkflowRunFact[] = [];
  const ignored = new Set<number>();
  const seen = new Set<string>();
  for (const w of [...facts.workflowRuns].sort((a, b) => b.id - a.id)) {
    const key = `${w.path ?? w.name}\n${w.event ?? ""}`;
    const own = OWN_WORKFLOW.test((w.path ?? "").split("@")[0]!) && w.event !== "pull_request" && w.event !== "push";
    if (own || seen.has(key)) {
      if (w.suiteId !== undefined) ignored.add(w.suiteId);
      continue;
    }
    if (w.conclusion !== "skipped") seen.add(key);
    counted.push(w);
  }
  const targetSuites = new Set(counted.filter((w) => !onPrCode(w.event)).map((w) => w.suiteId));

  const by: Record<One, Set<string>> = { passed: new Set(), failed: new Set(), pending: new Set() };
  let completedAt: string | undefined;
  let any = false;
  let ran = false;
  const suites = new Map<number, Set<One>>();
  const add = (name: string, r: One) => by[r].add(name.replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200) || "(unnamed)");
  const checkRuns = facts.checkRuns.filter((c) => !c.name.startsWith(OWN_CHECK_PREFIX) && (c.suiteId === undefined || !ignored.has(c.suiteId)));
  for (const c of checkRuns) {
    const r = fromConclusion(c.status, c.conclusion);
    add(c.name, r);
    if (c.suiteId !== undefined) suites.set(c.suiteId, (suites.get(c.suiteId) ?? new Set()).add(r));
    if (c.suiteId === undefined || !targetSuites.has(c.suiteId)) {
      any = true;
      ran ||= c.conclusion === "success";
    }
    if (c.status === "completed") completedAt = later(completedAt, c.completedAt);
  }
  for (const s of facts.statuses) {
    if (s.context.startsWith(OWN_CHECK_PREFIX)) continue;
    const r = fromStatus(s.state);
    add(s.context, r);
    any = true;
    ran ||= r === "passed";
    if (r !== "pending") completedAt = later(completedAt, s.updatedAt);
  }
  for (const w of counted) {
    if (!onPrCode(w.event)) continue;
    any = true;
    const r = fromConclusion(w.status, w.conclusion);
    // Its own name only where no job of it says the same.
    if (r !== "passed" && !(w.suiteId !== undefined && suites.get(w.suiteId)?.has(r))) add(w.name || w.path || "", r);
    if (w.status === "completed") completedAt = later(completedAt, w.updatedAt);
  }
  for (const n of evaluateCi(required, { ...facts, checkRuns }).pending) by.pending.add(n);

  const out: CiState = { state: "passed", required: [ALL_CHECKS], passed: [...by.passed], failed: [...by.failed], pending: [...by.pending] };
  out.state = out.failed.length > 0 ? "failed" : out.pending.length > 0 || !any ? "pending" : "passed";
  if (!any && out.failed.length === 0 && out.pending.length === 0) {
    out.absent = true;
    out.pending = ["no check has reported yet"];
  }
  if (out.state === "passed" && !ran) out.notRun = [ALL_CHECKS];
  if (out.state !== "pending" && completedAt !== undefined) out.completedAt = completedAt;
  return out;
}

/**
 * The base branch's required status checks: classic branch protection
 * (from the branch, which any reader may fetch) and rulesets, minus every
 * `ai-review/*` check. A required check's expected app is not compared.
 */
export async function requiredChecks(gh: Github, branch: string): Promise<string[]> {
  return (await allRequiredChecks(gh, branch)).filter((n) => !n.startsWith(OWN_CHECK_PREFIX));
}

/** Every required status check of the branch, `ai-review/*` ones too. */
export async function allRequiredChecks(gh: Github, branch: string): Promise<string[]> {
  return [...new Set([...(await gh.getBranchRequiredChecks(branch)), ...(await gh.getRulesetRequiredChecks(branch))])].sort();
}

/** The names `require` stands for on this PR. */
export async function resolveRequired(gh: Github, require: CiWaitConfig["require"], baseRef: string): Promise<string[]> {
  if (require === "off") return [];
  // With `all`: what is waited for before it reports.
  if (require === "required" || require === "all") return requiredChecks(gh, baseRef);
  return require.filter((n) => !n.startsWith(OWN_CHECK_PREFIX));
}

/** `all` on `sha`. Throws when the workflow runs cannot be read: what is still to come would not be known. */
export async function collectAll(gh: Github, sha: string, required: readonly string[]): Promise<CiState> {
  return evaluateAll(required, await readAllCiFacts(gh, sha));
}

/** Everything that reported on `sha`. The runs first: once they are read as completed, the checks read after them are final. */
export async function readAllCiFacts(gh: Github, sha: string): Promise<CiFacts> {
  const workflowRuns = await gh.listWorkflowRuns(sha);
  return { workflowRuns, checkRuns: await gh.listCheckRuns(sha), statuses: await gh.listStatuses(sha) };
}

/** Reads the facts for `required` on `sha` and evaluates them. */
export async function collectCi(gh: Github, sha: string, required: readonly string[], log: (line: string) => void): Promise<CiState> {
  if (required.length === 0) return evaluateCi([], { checkRuns: [], statuses: [], workflowRuns: [] });
  return evaluateCi(required, await readCiFacts(gh, sha, required, log));
}

/** Every check run and commit status of `sha`, and its workflow runs when one of `names` is neither. */
export async function readCiFacts(gh: Github, sha: string, names: readonly string[], log: (line: string) => void): Promise<CiFacts> {
  const facts: CiFacts = { checkRuns: await gh.listCheckRuns(sha), statuses: await gh.listStatuses(sha), workflowRuns: [] };
  if (unmatchedNames(names, facts).length > 0) {
    try {
      facts.workflowRuns = await gh.listWorkflowRuns(sha);
    } catch (e) {
      // Without actions: read, workflow names cannot be matched; they stay pending.
      log(`could not list workflow runs (needs actions: read): ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return facts;
}

/** Up to `max` names, then "and N more". */
export function nameList(names: readonly string[], max = 10): string {
  if (names.length <= max) return names.join(", ");
  return `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}
