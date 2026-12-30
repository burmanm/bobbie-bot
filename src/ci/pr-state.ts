/**
 * The PR state job (R-10 step 5, I-1, Q-23): takes a PR from "the bots are
 * done" to people (the `review/human` label) or, under a rule with
 * `mode: act`, to its merge: by GitHub auto-merge while the branch still
 * waits for required checks, else by the job itself (Q-102). The decision is
 * core/pr-state.ts; this reads its facts from GitHub's API and carries it
 * out.
 *
 * It holds no model key, checks nothing out and runs nothing from the PR.
 * Rules, guards and `.review/review-bot.yaml` are read at the base branch's
 * current tip, or come from the rules repository (C-3, D-7). It never
 * approves (P-8), and GitHub refuses its merge where the branch's protection
 * is not satisfied.
 *
 * Every run decides from the PR as it is now. An event only says which PRs
 * to look at, so a repeated, late or lost one does no harm; the scheduled
 * sweep looks at all of them, which also covers what GitHub has no event
 * for, such as a resolved thread.
 */
import {
  type AutoMergeFacts,
  type AutoMergeVerdict,
  autoMergeCommitBody,
  autoMergeLine,
  commitProblems,
  decidePrState,
  DEFAULT_HUMAN_LABEL,
  type DependencyFileFact,
  dependencyFileProblems,
  evaluateAutoMerge,
  type GuardSet,
  needsContent,
  ownAutoMergeHead,
  parseAutoMergeCheckText,
  type PrStateDecision,
  type PrStateFacts,
  type RuleSet,
} from "../core/index.ts";
// Directly, not through pipeline/index.ts, which loads pi (F-7).
import { type AgentSettings, NO_AGENT_SETTINGS } from "../pipeline/agent-settings.ts";
import { type BotConfigYaml, parseBotConfigYaml } from "../pipeline/config.ts";
import { hasAutoMergeRules, loadAutoMergeRules, loadGuards } from "../pipeline/guards.ts";
import { type Knowledge, knowledgeFile, type Rules } from "../pipeline/knowledge.ts";
import { parseCommentHead } from "../pipeline/prior.ts";
import { DEFAULT_DEPENDENCY_PATHS } from "../pipeline/skip.ts";
import { allRequiredChecks, type CheckRunFact, type CiFacts, type CiWaitConfig, evaluateCi, nameList, OWN_CHECK_PREFIX, parseCiRequire, readCiFacts } from "./ci-wait.ts";
import { COMPARE_MAX_FILES, type Comparison, type Github, GithubError } from "./github.ts";

export const MERGE_METHODS = ["squash", "merge"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

export interface PrStateInputs {
  /** Reviewer name: `ai-review/<name>` must have reported before a PR goes to people. */
  name: string;
  /** Workflow inputs; undefined when not given. */
  label?: string;
  require?: CiWaitConfig["require"];
  settings?: AgentSettings;
  /** The agent directory's path in the repository: a change to it is never merged by a rule (Q-75). */
  agentDirPath?: string;
  /** Central rules (R-9), already fetched for this repository. */
  rules?: Rules;
  /** Decide and report, change nothing. */
  dryRun?: boolean;
}

/** Which PRs an event is about. */
export type PrStateTarget = { kind: "pr"; number: number } | { kind: "sha"; sha: string } | { kind: "all" } | { kind: "none"; reason: string };

/** `workflow_run` events whose `head_sha` is the PR's head. Others, such as the review workflow resumed by CI, run on the default branch. */
const PR_RUN_EVENTS = ["pull_request", "pull_request_target", "push"];

export function prStateTarget(eventName: string, payload: unknown, pr?: number): PrStateTarget {
  const p = (payload ?? {}) as {
    pull_request?: { number?: unknown };
    workflow_run?: { event?: unknown; head_sha?: unknown };
    sha?: unknown;
  };
  if (pr !== undefined) return { kind: "pr", number: pr };
  const sha = (v: unknown): PrStateTarget => (typeof v === "string" && /^[0-9a-f]{40}$/.test(v) ? { kind: "sha", sha: v } : { kind: "none", reason: `the ${eventName} event names no commit` });
  switch (eventName) {
    case "pull_request_target":
      return Number.isSafeInteger(p.pull_request?.number) ? { kind: "pr", number: p.pull_request!.number as number } : { kind: "none", reason: "the event names no pull request" };
    case "workflow_run":
      return PR_RUN_EVENTS.includes(String(p.workflow_run?.event)) ? sha(p.workflow_run?.head_sha) : { kind: "all" };
    case "status":
      return sha(p.sha);
    case "schedule":
    case "workflow_dispatch":
      return { kind: "all" };
    default:
      return { kind: "none", reason: `event ${eventName} is not handled` };
  }
}

// ---- the PR as GitHub has it ----------------------------------------------

const PR_QUERY = `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    autoMergeAllowed mergeCommitAllowed squashMergeAllowed
    pullRequest(number: $number) {
      id state isDraft title headRefOid baseRefName mergeable mergeStateStatus reviewDecision authorAssociation
      author { __typename login }
      baseRef { target { oid } }
      labels(first: 100) { nodes { name } }
      autoMergeRequest { enabledBy { __typename login } commitBody }
      latestOpinionatedReviews(first: 100) { nodes { state author { login } } }
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved comments(first: 1) { nodes { body author { __typename login } } } }
      }
    }
  }
}`;

const ENABLE = `mutation($id: ID!, $head: GitObjectID!, $method: PullRequestMergeMethod!, $body: String!) {
  enablePullRequestAutoMerge(input: { pullRequestId: $id, expectedHeadOid: $head, mergeMethod: $method, commitBody: $body }) {
    pullRequest { state headRefOid autoMergeRequest { enabledBy { __typename login } commitBody } }
  }
}`;

const DISABLE = `mutation($id: ID!) {
  disablePullRequestAutoMerge(input: { pullRequestId: $id }) { pullRequest { id } }
}`;

interface Actor {
  __typename: string;
  login: string;
}

interface AutoMergeRequest {
  enabledBy: Actor | null;
  commitBody: string | null;
}

interface PrNode {
  id: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  title: string;
  headRefOid: string;
  baseRefName: string;
  mergeable: string;
  mergeStateStatus: string;
  reviewDecision: string | null;
  authorAssociation: string;
  author: Actor | null;
  baseRef: { target: { oid: string } | null } | null;
  labels: { nodes: Array<{ name: string }> } | null;
  autoMergeRequest: AutoMergeRequest | null;
  latestOpinionatedReviews: { nodes: Array<{ state: string; author: { login: string } | null }> } | null;
  reviewThreads: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<{ isResolved: boolean; comments: { nodes: Array<{ body: string; author: Actor | null }> } }>;
  };
}

interface PrView {
  pr: PrNode;
  repo: { autoMergeAllowed: boolean; mergeCommitAllowed: boolean; squashMergeAllowed: boolean };
  threads: PrNode["reviewThreads"]["nodes"];
}

async function readPr(gh: Github, number: number): Promise<PrView> {
  const [owner, name] = gh.repo.split("/");
  const threads: PrView["threads"] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 30; page++) {
    const r: { repository: (PrView["repo"] & { pullRequest: PrNode | null }) | null } = await gh.graphql(PR_QUERY, { owner, name, number, cursor });
    const pr = r.repository?.pullRequest;
    if (r.repository === null || !pr) throw new Error(`#${number} was not found`);
    threads.push(...pr.reviewThreads.nodes);
    if (!pr.reviewThreads.pageInfo.hasNextPage) return { pr, repo: r.repository, threads };
    cursor = pr.reviewThreads.pageInfo.endCursor;
  }
  throw new Error(`#${number} has more review threads than can be read`);
}

/** GraphQL names a bot without the `[bot]` that REST, rules and guards use. */
function loginOf(a: Actor | null): string {
  if (a === null) return "ghost";
  return a.__typename === "Bot" && !a.login.endsWith("[bot]") ? `${a.login}[bot]` : a.login;
}

const isBot = (a: Actor | null) => a?.__typename === "Bot";

// ---- the base branch ------------------------------------------------------

/** What the base branch says, read once per branch and tip. */
interface Base {
  label: string;
  /** The checks that must pass; empty when none is named. */
  required: string[];
  /** Every check the branch itself requires. */
  branchRequired: string[];
  mergeMethod?: MergeMethod;
  dependencyPaths: readonly string[];
  /** Undefined when no level has an `automerge.yaml`. */
  rules?: RuleSet;
  guards: GuardSet;
  /** Why no PR into this branch may be merged automatically. */
  problems: string[];
}

async function readBase(gh: Github, ref: string, tip: string, i: PrStateInputs, log: (line: string) => void): Promise<Base> {
  const settings = (i.settings ?? NO_AGENT_SETTINGS).reviewBot;
  const read = async (path: string) => {
    const text = await gh.getFile(path, tip);
    return text === undefined ? undefined : knowledgeFile(path, "base", text);
  };
  const [config, guards, automerge, branchRequired] = [
    await read(".review/review-bot.yaml"),
    await read(".review/guards.yaml"),
    await read(".review/automerge.yaml"),
    await allRequiredChecks(gh, ref),
  ];
  const problems: string[] = [];
  let yaml: BotConfigYaml = {};
  if (config !== undefined) {
    try {
      yaml = parseBotConfigYaml(config.text);
    } catch (e) {
      // As in the gate: the inputs hold. What it was meant to forbid is unknown, so nothing merges.
      problems.push(".review/review-bot.yaml on the base branch is invalid");
      log(`${ref}: ${message(e)}`);
    }
  }
  const notOff = (r: CiWaitConfig["require"] | undefined) => (r === "off" ? undefined : r);
  const names = (r: "off" | "required" | string[] | undefined) => notOff(Array.isArray(r) ? parseCiRequire(r.join("\n")) : r);
  // Layered as the gate's configuration (F-7): the base branch's YAML, the inputs, settings.json.
  const require = names(yaml.state?.require) ?? names(yaml.ci?.require) ?? notOff(i.require) ?? names(settings.state?.require) ?? names(settings.ci?.require) ?? "required";
  const k: Knowledge = { guidelines: [], areas: [], ...(guards === undefined ? {} : { guards }), ...(automerge === undefined ? {} : { automerge }), ...(i.rules === undefined ? {} : { rules: i.rules }) };
  const mergeMethod = yaml.state?.mergeMethod ?? settings.state?.mergeMethod;
  const rules = hasAutoMergeRules(k) ? loadAutoMergeRules(k) : undefined;
  const guardSet = loadGuards(k);
  for (const e of [...(rules?.errors ?? []), ...guardSet.errors]) log(`${ref}: ${e.source}: ${e.error}`);
  return {
    label: yaml.state?.label ?? i.label ?? settings.state?.label ?? DEFAULT_HUMAN_LABEL,
    required: (require === "required" ? branchRequired : (require as string[])).filter((n) => !n.startsWith(OWN_CHECK_PREFIX)),
    branchRequired,
    ...(mergeMethod === undefined ? {} : { mergeMethod }),
    dependencyPaths: yaml.skip?.dependencies?.paths ?? settings.skip?.dependencies?.paths ?? DEFAULT_DEPENDENCY_PATHS,
    ...(rules === undefined ? {} : { rules }),
    guards: guardSet,
    problems,
  };
}

// ---- one PR ---------------------------------------------------------------

/** The newest run of each `ai-review/*` check. */
function ownChecks(runs: readonly CheckRunFact[]): Map<string, CheckRunFact> {
  const out = new Map<string, CheckRunFact>();
  for (const r of runs) {
    if (!r.name.startsWith(OWN_CHECK_PREFIX)) continue;
    const seen = out.get(r.name);
    if (seen === undefined || (r.id ?? 0) > (seen.id ?? 0)) out.set(r.name, r);
  }
  return out;
}

/** Why the bots' checks do not carry a rule that needs a review: each must have succeeded and said `eligible` for this head (Q-78). */
function reviewProblems(own: ReadonlyMap<string, CheckRunFact>, name: string, headSha: string): string[] {
  const main = `${OWN_CHECK_PREFIX}${name}`;
  const out = own.has(main) ? [] : [`${main} has not reported on this head`];
  for (const [n, c] of own) {
    if (c.status !== "completed") out.push(`${n} is not finished`);
    else if (c.conclusion !== "success") out.push(`${n} completed ${c.conclusion ?? "without a conclusion"}, not success`);
    else {
      const v = parseAutoMergeCheckText(c.summary ?? "");
      if (v === undefined) out.push(`${n} states no auto-merge verdict (reviewBot.autoMerge.publish)`);
      else if (v.headSha !== headSha) out.push(`${n} states a verdict for another head`);
      else if (!v.eligible) out.push(`${n} says the PR is not eligible`);
    }
  }
  return out;
}

/** The branch's required checks. `evaluateCi` leaves out `ai-review/*`, which no wait for CI looks at (C-9); GitHub does wait for them. */
function branchChecks(required: readonly string[], facts: CiFacts): { failed: string[]; pending: string[] } {
  const ci = evaluateCi(required, facts);
  const own = ownChecks(facts.checkRuns);
  const out = { failed: ci.failed, pending: ci.pending };
  for (const n of required.filter((r) => r.startsWith(OWN_CHECK_PREFIX))) {
    const c = own.get(n);
    if (c === undefined || c.status !== "completed") out.pending.push(n);
  }
  return out;
}

/** Checks that failed on the head, named or not: a rule does not merge over a red PR. */
function failedChecks(facts: CiFacts): string[] {
  const runs = facts.checkRuns.filter((c) => !c.name.startsWith(OWN_CHECK_PREFIX) && ["failure", "timed_out", "startup_failure"].includes(c.conclusion ?? ""));
  const statuses = facts.statuses.filter((s) => s.state === "failure" || s.state === "error");
  return [...runs.map((c) => c.name), ...statuses.map((s) => s.context)];
}

const lower = (s: string) => s.toLowerCase();

interface Gathered {
  facts: PrStateFacts;
  base: Base;
  method?: MergeMethod;
  verdict?: AutoMergeVerdict;
  /** The verdict in one line, or why there is none, when the repository has rules. */
  verdictLine?: string;
}

async function gather(gh: Github, view: PrView, base: Base, baseTip: string, i: PrStateInputs, log: (line: string) => void): Promise<Gathered> {
  const { pr, repo, threads } = view;
  const headSha = pr.headRefOid;
  const labels = (pr.labels?.nodes ?? []).map((l) => l.name);
  const ciFacts: CiFacts = await readCiFacts(gh, headSha, [...base.required, ...base.branchRequired.filter((n) => !n.startsWith(OWN_CHECK_PREFIX))], log);
  const ci = evaluateCi(base.required, ciFacts);
  const own = ownChecks(ciFacts.checkRuns);
  const running = [...own.values()].some((c) => c.status !== "completed");
  const open = threads.filter((t) => !t.isResolved);
  const important = open.filter((t) => {
    const root = t.comments.nodes[0];
    return root !== undefined && isBot(root.author) && parseCommentHead(root.body).tag === "important";
  });
  const ciState = base.required.length === 0 ? "none" : ci.state;
  const by = pr.autoMergeRequest;
  const ourHead = by === null ? undefined : ownAutoMergeHead({ byBot: isBot(by.enabledBy), commitBody: by.commitBody });

  let verdict: AutoMergeVerdict | undefined;
  let verdictLine: string | undefined;
  const author = loginOf(pr.author);
  // The comparison is only read when a rule could apply to this author.
  const reachable = (base.rules?.rules ?? []).filter((r) => r.authors === undefined || r.authors.some((a) => lower(a) === lower(author)));
  if (base.rules !== undefined && reachable.length === 0) verdictLine = `not eligible: ${base.rules.rules.length === 0 ? "no auto-merge rule" : `author ${author} not allowed by any rule`}`;
  if (base.rules !== undefined && reachable.length > 0 && !pr.isDraft) {
    const cmp = await gh.compare(baseTip, headSha);
    const complete = cmp.files.length < COMPARE_MAX_FILES;
    const extra = (i.settings ?? NO_AGENT_SETTINGS).reviewBot.autoMerge?.neverEligible;
    const facts: AutoMergeFacts = {
      repo: gh.repo,
      headSha,
      author,
      authorAssociation: pr.authorAssociation,
      labels,
      ...(complete
        ? {
            paths: cmp.files.flatMap((f) => (f.previousPath === undefined ? [f.path] : [f.path, f.previousPath])),
            size: { files: cmp.files.length, changedLines: cmp.files.reduce((n, f) => n + f.additions + f.deletions, 0) },
          }
        : {}),
      dependencyPaths: base.dependencyPaths,
      never: {
        ...(i.agentDirPath === undefined ? {} : { agentDirPath: i.agentDirPath }),
        ...(extra === undefined ? {} : { extra }),
        isRulesRepo: i.rules !== undefined && lower(i.rules.repo) === lower(gh.repo),
      },
      ci: ciState === "none" ? "not named" : ciState,
      // Needs-human notes are not counted here; the verdict the review published covers them.
      review: { conclusion: "success", important: 0, needsHuman: 0, openThreads: open.length, problems: reviewProblems(own, i.name, headSha) },
    };
    if (complete && reachable.some((r) => r.withoutReview === true)) {
      const notRun = (ci.notRun ?? []).map((n) => `required CI ${n} was skipped, which proves nothing without a review`);
      facts.unreviewed = { problems: [...(await unreviewedProblems(gh, author, headSha, cmp)), ...notRun] };
    }
    verdict = evaluateAutoMerge(base.rules, base.guards, facts);
    verdictLine = complete ? autoMergeLine(verdict) : `not eligible: ${COMPARE_MAX_FILES} or more files changed, more than GitHub lists`;
  }

  const allowed: Record<MergeMethod, boolean> = { squash: repo.squashMergeAllowed, merge: repo.mergeCommitAllowed };
  const method = base.mergeMethod === undefined ? MERGE_METHODS.find((m) => allowed[m]) : allowed[base.mergeMethod] ? base.mergeMethod : undefined;
  // Every check the branch requires, `ai-review/*` ones too: GitHub waits for those as well.
  const branch = branchChecks(base.branchRequired, ciFacts);
  const actProblems = [...base.problems];
  if (method === undefined) actProblems.push(`the repository does not allow ${base.mergeMethod ?? "squash or merge"} merges`);
  if ((pr.latestOpinionatedReviews?.nodes ?? []).some((r) => r.state === "CHANGES_REQUESTED")) actProblems.push("a reviewer requested changes");
  else if (pr.reviewDecision === "REVIEW_REQUIRED" || pr.reviewDecision === "CHANGES_REQUESTED") actProblems.push("the branch needs an approving review, which the bot never gives (P-8)");
  // The merge would be refused, or auto-merge would wait for ever, and nobody would be told.
  if (pr.mergeable === "CONFLICTING") actProblems.push("it conflicts with the base branch");
  if (pr.mergeStateStatus === "BEHIND") actProblems.push("the branch must be brought up to date first");
  const failed = [...new Set([...branch.failed, ...failedChecks(ciFacts)])];
  if (failed.length > 0) actProblems.push(`other checks failed: ${nameList(failed)}`);

  const detail = ciState === "failed" ? ci.failed : ciState === "pending" ? ci.pending : ci.required;
  return {
    facts: {
      open: true,
      draft: pr.isDraft,
      headSha,
      labels,
      humanLabel: base.label,
      ci: { state: ciState, detail: nameList(detail) },
      check: running ? "running" : own.has(`${OWN_CHECK_PREFIX}${i.name}`) ? "completed" : "missing",
      openImportant: important.length,
      verdict,
      actProblems,
      branchWaitsFor: branch.pending,
      autoMergeAllowed: repo.autoMergeAllowed,
      autoMerge: by === null ? undefined : { ours: ourHead !== undefined, headSha: ourHead },
    },
    base,
    ...(method === undefined ? {} : { method }),
    ...(verdict === undefined ? {} : { verdict }),
    ...(verdictLine === undefined ? {} : { verdictLine }),
  };
}

/** Q-101: who made the commits, and what changed inside the dependency files. */
async function unreviewedProblems(gh: Github, author: string, headSha: string, cmp: Comparison): Promise<string[]> {
  const commits = commitProblems(author, headSha, cmp.commits, cmp.totalCommits);
  const files: DependencyFileFact[] = cmp.files.map((f) => ({ path: f.path, status: f.status }));
  // Without the contents: is it worth reading them?
  const cheap = dependencyFileProblems(files.filter((f) => !needsContent(f.path) || f.status !== "modified"));
  const read = files.filter((f) => needsContent(f.path) && f.status === "modified");
  if (commits.length > 0 || cheap.length > 0) return [...commits, ...cheap];
  if (read.length > 20) return [`${read.length} go.mod files changed, more than are checked without a review`];
  for (const f of read) {
    f.before = await gh.getFile(f.path, cmp.mergeBaseSha);
    f.after = await gh.getFile(f.path, headSha);
  }
  return dependencyFileProblems(files);
}

// ---- carrying it out ------------------------------------------------------

export interface PrStateResult {
  number: number;
  headSha?: string;
  decision?: PrStateDecision;
  /** The auto-merge verdict, one line, when the repository has rules. */
  verdict?: string;
  /** What was changed on GitHub (or would be, in a dry run). */
  did: string[];
  error?: string;
}

export interface PrStateDeps {
  sleep?: (ms: number) => Promise<void>;
}

/** GitHub refuses auto-merge on a PR it could merge now ("Pull request is in clean status"). */
const MERGEABLE_NOW = /\b(clean|unstable|has_hooks)\b.*\bstatus\b/i;
const MERGE_TRIES = 3;
const MERGE_WAIT_MS = 5000;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const oneLine = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, max);

/** Squash takes its first line from the PR's title already. */
const bodyFor = (pr: PrNode, ruleId: string, method: MergeMethod) => autoMergeCommitBody(method === "merge" ? pr.title : "", ruleId, pr.headRefOid).trimStart();

/** Turns auto-merge on: `on`, `now` when GitHub could merge at once and so refuses it, or why not. */
async function enable(gh: Github, pr: PrNode, ruleId: string, method: MergeMethod): Promise<"on" | "now" | { refused: string }> {
  type Result = { enablePullRequestAutoMerge: { pullRequest: Pick<PrNode, "state" | "headRefOid" | "autoMergeRequest"> | null } | null };
  let after;
  try {
    const r = await gh.graphql<Result>(ENABLE, { id: pr.id, head: pr.headRefOid, method: method.toUpperCase(), body: bodyFor(pr, ruleId, method) });
    after = r.enablePullRequestAutoMerge?.pullRequest;
  } catch (e) {
    if (!(e instanceof GithubError)) throw e;
    return MERGEABLE_NOW.test(e.message) ? "now" : { refused: `GitHub refused auto-merge: ${oneLine(e.message, 200)}` };
  }
  if (after?.state === "MERGED") return "on";
  const on = after?.autoMergeRequest;
  if (on && ownAutoMergeHead({ byBot: isBot(on.enabledBy), commitBody: on.commitBody }) === pr.headRefOid) return "on";
  // Not recognizable later as this job's, so it could not be withdrawn: off again.
  if (on) await gh.graphql(DISABLE, { id: pr.id });
  return { refused: on && !isBot(on.enabledBy) ? "the job's token is a person's, so its auto-merge could not be told from that person's" : "GitHub did not record the auto-merge request as sent" };
}

/** Merges the head that was decided for; returns why GitHub refused, or undefined when it is merged. */
async function merge(gh: Github, number: number, pr: PrNode, ruleId: string, method: MergeMethod, sleep: (ms: number) => Promise<void>): Promise<string | undefined> {
  for (let n = 1; ; n++) {
    try {
      await gh.mergePull(number, pr.headRefOid, method, bodyFor(pr, ruleId, method));
      return undefined;
    } catch (e) {
      // 409: the head moved, and its own run decides. 405: not mergeable, which also covers a base branch that just changed.
      if (!(e instanceof GithubError) || e.status === 409) throw e;
      if (e.status === 405 && n < MERGE_TRIES) await sleep(MERGE_WAIT_MS);
      else return `GitHub refused the merge: ${oneLine(e.message, 200)}`;
    }
  }
}

async function carryOut(gh: Github, number: number, view: PrView, g: Gathered, o: { dryRun: boolean; sleep: (ms: number) => Promise<void> }): Promise<{ decision: PrStateDecision; did: string[] }> {
  const did: string[] = [];
  const { pr } = view;
  const { headSha, humanLabel } = g.facts;
  const step = async (what: string, f: () => Promise<unknown>) => {
    if (!o.dryRun) await f();
    did.push(o.dryRun ? `would: ${what}` : what);
  };

  let d = decidePrState(g.facts);
  let action = d.merge;
  // First, and an error ends the PR here: nothing else matters while a withdrawn auto-merge is still on.
  if (action === "disable" || action === "renew") await step(`auto-merge off${action === "renew" ? " (it was for an earlier head)" : ""}`, () => gh.graphql(DISABLE, { id: pr.id }));
  let refused: string | undefined;
  if (action === "enable" || action === "renew") {
    const rule = g.verdict!.rule!.id;
    const r = o.dryRun ? "on" : await enable(gh, pr, rule, g.method!);
    if (r === "on") await step(`auto-merge on (${g.method}), rule ${rule}`, async () => {});
    else if (r === "now") action = "merge";
    else refused = r.refused;
  }
  if (action === "merge") {
    const rule = g.verdict!.rule!.id;
    if (!o.dryRun) refused = await merge(gh, number, pr, rule, g.method!, o.sleep);
    if (refused === undefined) await step(`merged (${g.method}), rule ${rule}`, async () => {});
  }
  // Nothing is on and nothing merged: decide again, as for any PR that cannot merge by itself.
  if (refused !== undefined) d = decidePrState({ ...g.facts, autoMerge: undefined, actProblems: [...g.facts.actProblems, refused] });

  if (d.label === "remove") {
    const have = g.facts.labels.find((l) => lower(l) === lower(humanLabel)) ?? humanLabel;
    await step(`label ${humanLabel} removed`, () => gh.removeLabel(number, have));
  } else if (d.label === "add") {
    await step(`label ${humanLabel} added`, async () => {
      await gh.addLabel(number, humanLabel);
      // A push in the meantime: its own run may already have looked for the label and found none.
      const now = await gh.getPull(number);
      if (now.state === "open" && now.headSha === headSha) return;
      await gh.removeLabel(number, humanLabel);
      throw new Error(now.state === "open" ? "the head moved while the label was added; the label was removed and the new head's own run decides" : "the PR was closed or merged meanwhile; the label was removed");
    });
  }
  return { decision: d, did };
}

/**
 * Decide and carry out the state of every PR the event is about. One PR's
 * error is reported with that PR and does not stop the others.
 */
export async function runPrState(gh: Github, target: PrStateTarget, i: PrStateInputs, log: (line: string) => void, deps: PrStateDeps = {}): Promise<PrStateResult[]> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let numbers: number[];
  if (target.kind === "none") {
    log(target.reason);
    return [];
  }
  if (target.kind === "pr") numbers = [target.number];
  else {
    const open = await gh.listOpenPulls();
    numbers = open.filter((p) => target.kind === "all" || p.headSha === target.sha).map((p) => p.number);
    if (numbers.length === 0) log(target.kind === "all" ? "no open pull request" : `no open pull request has the head ${target.sha.slice(0, 7)}`);
  }
  const bases = new Map<string, Promise<Base>>();
  const results: PrStateResult[] = [];
  for (const number of numbers) {
    const result: PrStateResult = { number, did: [] };
    results.push(result);
    try {
      const view = await readPr(gh, number);
      result.headSha = view.pr.headRefOid;
      const tip = view.pr.baseRef?.target?.oid;
      if (view.pr.state !== "OPEN") {
        result.decision = { state: "closed", reasons: ["the PR is closed"], label: "keep", merge: "keep" };
      } else if (tip === undefined) throw new Error(`its base branch ${view.pr.baseRefName} does not exist`);
      else {
        const key = `${tip} ${view.pr.baseRefName}`;
        let base = bases.get(key);
        if (base === undefined) bases.set(key, (base = readBase(gh, view.pr.baseRefName, tip, i, log)));
        const g = await gather(gh, view, await base, tip, i, log);
        if (g.verdictLine !== undefined) result.verdict = g.verdictLine;
        const done = await carryOut(gh, number, view, g, { dryRun: i.dryRun === true, sleep });
        result.decision = done.decision;
        result.did = done.did;
      }
    } catch (e) {
      result.error = message(e);
    }
    log(resultLine(result));
  }
  return results;
}

/** One line per PR for the log and the job summary. File names and branch names in it come from the PR: the caller makes it safe. */
export function resultLine(r: PrStateResult): string {
  const at = `#${r.number}${r.headSha === undefined ? "" : ` ${r.headSha.slice(0, 7)}`}`;
  if (r.error !== undefined) return oneLine(`${at}: failed: ${r.error}`, 1000);
  const d = r.decision!;
  return oneLine(`${at}: ${d.state}: ${d.reasons.join("; ")}${r.verdict === undefined ? "" : `. Auto-merge: ${r.verdict}`}${r.did.length === 0 ? "" : `. Done: ${r.did.join(", ")}`}`, 1000);
}
