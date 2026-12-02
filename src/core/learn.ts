/**
 * The learn job's deterministic part (R-5 step 1; L-4 steps 1–3, L-5, L-8):
 * clusters of finding outcomes and of missed issues, built from the store's
 * outcome and metrics records alone, as typed JSON in the shared report
 * envelope (`kind: "learn"`) and as Markdown rendered from it. Pure: the
 * caller reads the store. No model: a `learner` role, when configured, works
 * from these clusters (L-4 steps 4–7).
 *
 * Definitions, where L-4 leaves a choice:
 *
 * - **Select** (step 1): outcomes decided at or after `since` (their `at`),
 *   and missed issues of PRs that ended at or after it. Without `since`,
 *   everything in the store. Open threads and open PRs are left out: their
 *   outcome can still change.
 * - **Cluster** (step 2): findings with the same outcome, category, first
 *   cited rule (`ruleRefs[0]`, normalized as a heading; none is a group of
 *   its own) and location pattern. The pattern is the path's first
 *   directory and its kind of file: `pkg/**\/*.go`, `pkg/**\/*_test.go`,
 *   `*.md` for a file at the root. Missed issues (no category, no rule)
 *   cluster by pattern alone.
 * - **Threshold** (step 3): a cluster counts when the findings that count
 *   span at least `minPrs` PRs (3, as RP's tuner). A person's reply counts
 *   only when a maintainer wrote it (L-8); `fixed` counts whoever decided it,
 *   because the code change is the evidence. Other replies are recorded as
 *   not counted. Every human thread counts for a missed issue: the store does
 *   not keep its author's role.
 * - **Action** (step 4's table, as a suggestion only): `wrong` → a
 *   clarification or "Don't flag" line; `intentional` → "Don't flag";
 *   `not-worth-it` → demote to Nit or "Don't flag"; missed → "Focus on";
 *   `fixed` → a check candidate (L-5) when most of its findings are
 *   mechanizable and most decided findings of its group (same category, rule
 *   and pattern, any outcome) are `fixed`, else nothing to do; `unlabelled` →
 *   nothing to propose, a data-quality gap.
 *
 * Reply reasons, paths and rule names come from PR threads and model output:
 * untrusted. The Markdown shows them only as code spans (H-51). Links are
 * built here from the repository name, PR number and comment id, which are
 * checked. The output has no clock: `generatedAt` is the newest stored
 * record's, so the same store gives the same bytes.
 */
import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { type FindingOutcome, OUTCOMES, ACTOR_ROLES, type PrOutcomes } from "./outcomes.ts";
import type { PrMetrics } from "./pr-metrics.ts";
import { buildRulesData, ruleKey, RulesData } from "./learn-rules.ts";
import { markdownTable, untrustedCell } from "./report.ts";
import type { RunRecord } from "./run-record.ts";
import { RUN_RECORD_TOOL } from "./run-record.ts";
import { Category, Tag } from "./schemas.ts";

export const LEARN_SCHEMA_VERSION = 1;
/** L-4 step 3: a cluster counts when it spans at least this many PRs. */
export const LEARN_MIN_PRS = 3;
/** Findings listed per cluster in the JSON; the counts cover all. */
const MAX_LISTED = 50;
/** Findings listed per cluster in the Markdown. */
const MARKDOWN_LISTED = 10;

export const LEARN_ACTIONS = ["clarify-or-dont-flag", "dont-flag", "demote-or-dont-flag", "focus-on", "check-candidate", "none", "label-outcomes"] as const;
export type LearnAction = (typeof LEARN_ACTIONS)[number];

/** What L-4 step 4 proposes for each action, for people reading the report. */
export const ACTION_TEXT: Record<LearnAction, string> = {
  "clarify-or-dont-flag": "Clarification or a “Don't flag” line, with the reason taken from the replies",
  "dont-flag": "A “Don't flag” line naming the intentional pattern and why",
  "demote-or-dont-flag": "Demote to Nit, or a “Don't flag” line",
  "focus-on": "A “Focus on” line, phrased as the question a reviewer should ask",
  "check-candidate": "A deterministic check instead (L-5, R-6)",
  none: "Nothing: the findings were fixed",
  "label-outcomes": "Nothing to propose: resolved without a reply prefix (a data-quality gap)",
};

/** Actions a `learner` may draft a `REVIEW.md` edit for (L-4 steps 4–5). */
export const DRAFTABLE_ACTIONS: readonly LearnAction[] = ["clarify-or-dont-flag", "dont-flag", "demote-or-dont-flag", "focus-on"];

const Count = Type.Integer({ minimum: 0 });
const Share = Type.Number({ minimum: 0, maximum: 1 });
const Line = Type.Integer({ minimum: 1 });
const Id = Type.String({ pattern: "^[0-9a-f]{12}$" });
const IsoDate = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });

export const ClusterFinding = Type.Object(
  {
    prNumber: Type.Integer({ minimum: 1 }),
    commentId: Type.String(),
    runId: Type.String(),
    fingerprint: Type.String(),
    path: Type.String(),
    startLine: Line,
    endLine: Line,
    tag: Tag,
    mechanizable: Type.Boolean(),
    actorRole: Type.Optional(Type.Enum(ACTOR_ROLES)),
    /** Counts towards the threshold (L-8). */
    counted: Type.Boolean(),
    /** One line from the reply; untrusted. */
    reason: Type.Optional(Type.String()),
    at: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type ClusterFinding = Static<typeof ClusterFinding>;

export const Cluster = Type.Object(
  {
    /** First 12 hex of the key's SHA-256: stable across runs, names a proposal (L-8 "no duplicates"). */
    id: Id,
    outcome: Type.Enum(OUTCOMES),
    category: Category,
    /** The first cited rule, normalized; absent when the findings cite none. */
    rule: Type.Optional(Type.String()),
    pattern: Type.String(),
    /** PRs of the findings that count, ascending. */
    prs: Type.Array(Type.Integer({ minimum: 1 })),
    /** PRs of every finding, ascending. */
    prsAll: Type.Array(Type.Integer({ minimum: 1 })),
    findings: Type.Object({ total: Count, counted: Count, mechanizable: Count }, { additionalProperties: false }),
    mechanizableShare: Share,
    /** `fixed` over the decided findings of the same category, rule and pattern. */
    groupFixedShare: Share,
    meetsThreshold: Type.Boolean(),
    action: Type.Enum(LEARN_ACTIONS),
    /** At most 50, newest first. */
    listed: Type.Array(ClusterFinding),
  },
  { additionalProperties: false },
);
export type Cluster = Static<typeof Cluster>;

export const MissedLocation = Type.Object(
  {
    prNumber: Type.Integer({ minimum: 1 }),
    path: Type.String(),
    startLine: Type.Optional(Line),
    endLine: Type.Optional(Line),
    droppedNearby: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type MissedLocation = Static<typeof MissedLocation>;

export const MissedCluster = Type.Object(
  {
    id: Id,
    pattern: Type.String(),
    prs: Type.Array(Type.Integer({ minimum: 1 })),
    count: Count,
    droppedNearby: Count,
    meetsThreshold: Type.Boolean(),
    action: Type.Literal("focus-on"),
    listed: Type.Array(MissedLocation),
  },
  { additionalProperties: false },
);
export type MissedCluster = Static<typeof MissedCluster>;

export const ProposalStats = Type.Object(
  {
    open: Count,
    merged: Count,
    closedUnmerged: Count,
    /** Merged over merged and closed unmerged; absent before any is decided. */
    acceptance: Type.Optional(Share),
  },
  { additionalProperties: false },
);
export type ProposalStats = Static<typeof ProposalStats>;

/** L-8: the label on everything the learn job opens. */
export const LEARN_LABEL = "agent/review-learn";
/** L-8 "least privilege": the learn job pushes only below this. */
export const LEARN_BRANCH_PREFIX = "agent/review-learn/";
/** GitHub's limit on an issue or PR body is 65,536 characters; stay below it. */
export const MAX_ISSUE_BODY = 60_000;
/** L-8: retune or switch off below roughly this acceptance. */
export const MIN_ACCEPTANCE = 0.5;

export const LearnRepo = Type.Object(
  {
    repo: Type.String(),
    selected: Type.Object(
      {
        /** Decided outcomes selected. */
        outcomes: Count,
        /** Of those, counted towards thresholds. */
        counted: Count,
        missed: Count,
        prs: Count,
      },
      { additionalProperties: false },
    ),
    /** Threshold ones first, then by PRs; every cluster, so the JSON is the data L-4 exports. */
    clusters: Type.Array(Cluster),
    missed: Type.Array(MissedCluster),
    /** L-6: per `REVIEW.md` line, when the file was given. */
    rules: Type.Optional(RulesData),
    /** L-8 "measured": the learn job's PRs on the repository, read from GitHub. */
    proposals: Type.Optional(ProposalStats),
  },
  { additionalProperties: false },
);
export type LearnRepo = Static<typeof LearnRepo>;

/**
 * A lesson seen in two or more repositories (L-3 level 5): clusters of the
 * same kind of comment, each at the threshold in its own repository. It
 * lands in the organization's rules repository (`org/REVIEW.md`, R-9) or in
 * the shared guidelines' source-of-truth repository, never in one
 * repository's `REVIEW.md` alone.
 */
export const SharedLesson = Type.Object(
  {
    /** Stable across runs: the key's hash. */
    id: Id,
    kind: Type.Union([Type.Literal("outcomes"), Type.Literal("missed")]),
    outcome: Type.Optional(Type.Enum(OUTCOMES)),
    category: Type.Optional(Category),
    pattern: Type.String(),
    action: Type.Enum(LEARN_ACTIONS),
    /** Each repository's cluster, by repository. */
    repos: Type.Array(Type.Object({ repo: Type.String(), cluster: Id, prs: Count }, { additionalProperties: false }), { minItems: 2 }),
    /** Where it would land: `<rules repository>:org/REVIEW.md`, or absent when no rules repository was named. */
    target: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type SharedLesson = Static<typeof SharedLesson>;

export const LearnReport = Type.Object(
  {
    tool: Type.Literal(RUN_RECORD_TOOL),
    toolVersion: Type.String(),
    repo: Type.String(),
    generatedAt: Type.String(),
    kind: Type.Literal("learn"),
    schemaVersion: Type.Literal(LEARN_SCHEMA_VERSION),
    name: Type.String(),
    since: Type.Optional(IsoDate),
    minPrs: Type.Integer({ minimum: 1 }),
    repos: Type.Array(LearnRepo),
    /** L-3 level 5: lessons over the threshold in two or more repositories. */
    shared: Type.Optional(Type.Array(SharedLesson)),
    /** The organization's rules repository (R-9), where shared lessons land. */
    rulesRepo: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type LearnReport = Static<typeof LearnReport>;

export interface LearnInputRepo {
  repo: string;
  outcomes: readonly PrOutcomes[];
  metrics: readonly PrMetrics[];
  /** The default branch's root `REVIEW.md`, for L-6's per-line data. */
  reviewMd?: string;
  /** The repository's run records: citation times and the spot-check (L-6). */
  records?: readonly RunRecord[];
  /** The learn job's PRs on the repository (L-8), read from GitHub. */
  proposals?: ProposalStats;
}

export interface LearnInput {
  name: string;
  toolVersion: string;
  /** An ISO date or time; outcomes decided from then on. */
  since?: string;
  minPrs?: number;
  /** L-6's window for "not cited", in days. */
  pruneDays?: number;
  /** The organization's rules repository (R-9), owner/name: shared lessons name its `org/REVIEW.md`. */
  rulesRepo?: string;
  repos: readonly LearnInputRepo[];
}

// ---- keys ------------------------------------------------------------------

/** The kind of file a path is, as a glob: `*_test.go`, `*.test.ts`, `*.go`, or the name when it has no extension. */
function fileKind(name: string): string {
  const test = /(_test|\.test|\.spec|_spec)\.([A-Za-z0-9]+)$/.exec(name);
  if (test !== null) return `*${test[1]}.${test[2]}`;
  const ext = /\.([A-Za-z0-9]+)$/.exec(name);
  if (ext !== null && ext.index > 0) return `*.${ext[1]}`;
  return name;
}

/** L-4 step 2's location pattern: the first directory and the kind of file. */
export function locationPattern(path: string): string {
  const parts = path.split("/").filter((p) => p !== "");
  const name = parts.at(-1) ?? path;
  const kind = fileKind(name);
  return parts.length > 1 ? `${parts[0]}/**/${kind}` : kind;
}

function shortId(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

// ---- computing ---------------------------------------------------------------

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const uniqSorted = (ns: Iterable<number>) => [...new Set(ns)].sort((a, b) => a - b);

/** L-8: a person's reply counts only when a maintainer wrote it; a fix counts whoever decided it. */
export function countsTowardThreshold(f: FindingOutcome): boolean {
  if (f.outcome === undefined) return false;
  if (f.outcome === "fixed") return true;
  return f.actorRole === "maintainer";
}

function actionFor(outcome: FindingOutcome["outcome"] & string, checkCandidate: boolean): LearnAction {
  switch (outcome) {
    case "wrong":
      return "clarify-or-dont-flag";
    case "intentional":
      return "dont-flag";
    case "not-worth-it":
      return "demote-or-dont-flag";
    case "fixed":
      return checkCandidate ? "check-candidate" : "none";
    default:
      return "label-outcomes";
  }
}

interface Entry {
  pr: number;
  f: FindingOutcome;
}

function sinceMs(since: string | undefined): number {
  if (since === undefined) return -Infinity;
  const t = Date.parse(since);
  if (Number.isNaN(t)) throw new Error(`invalid since: ${JSON.stringify(since)}`);
  return t;
}

const byListOrder = (a: ClusterFinding, b: ClusterFinding) => cmp(b.at ?? "", a.at ?? "") || a.prNumber - b.prNumber || cmp(a.commentId, b.commentId);

function clusterFinding(e: Entry): ClusterFinding {
  const f = e.f;
  const c: ClusterFinding = {
    prNumber: e.pr,
    commentId: f.commentId,
    runId: f.runId,
    fingerprint: f.fingerprint,
    path: f.anchor.path,
    startLine: f.anchor.startLine,
    endLine: f.anchor.endLine,
    tag: f.tag,
    mechanizable: f.mechanizable,
    counted: countsTowardThreshold(f),
  };
  if (f.actorRole !== undefined) c.actorRole = f.actorRole;
  if (f.reason !== undefined) c.reason = f.reason;
  if (f.at !== undefined) c.at = f.at;
  return c;
}

/** Clusters of one repository's selected outcomes (L-4 steps 2–4). */
export function clusterOutcomes(repo: string, entries: readonly Entry[], minPrs: number): Cluster[] {
  const groups = new Map<string, Entry[]>();
  const clusters = new Map<string, Entry[]>();
  for (const e of entries) {
    const rule = e.f.ruleRefs?.[0] === undefined ? undefined : ruleKey(e.f.ruleRefs[0]);
    const group = JSON.stringify([e.f.category, rule ?? null, locationPattern(e.f.anchor.path)]);
    groups.set(group, [...(groups.get(group) ?? []), e]);
    const key = JSON.stringify([group, e.f.outcome]);
    clusters.set(key, [...(clusters.get(key) ?? []), e]);
  }
  const out: Cluster[] = [];
  for (const [key, members] of clusters) {
    const [group, outcome] = JSON.parse(key) as [string, NonNullable<FindingOutcome["outcome"]>];
    const [category, rule, pattern] = JSON.parse(group) as [FindingOutcome["category"], string | null, string];
    const g = groups.get(group)!;
    const counted = members.filter((e) => countsTowardThreshold(e.f));
    const prs = uniqSorted(counted.map((e) => e.pr));
    const mechanizable = members.filter((e) => e.f.mechanizable).length;
    const groupFixedShare = r6(g.filter((e) => e.f.outcome === "fixed").length / g.length);
    const mechanizableShare = r6(mechanizable / members.length);
    const meetsThreshold = prs.length >= minPrs;
    const checkCandidate = outcome === "fixed" && meetsThreshold && mechanizableShare > 0.5 && groupFixedShare > 0.5;
    const c: Cluster = {
      id: shortId(`${repo}\n${key}`),
      outcome,
      category,
      pattern,
      prs,
      prsAll: uniqSorted(members.map((e) => e.pr)),
      findings: { total: members.length, counted: counted.length, mechanizable },
      mechanizableShare,
      groupFixedShare,
      meetsThreshold,
      action: actionFor(outcome, checkCandidate),
      listed: members.map(clusterFinding).sort(byListOrder).slice(0, MAX_LISTED),
    };
    if (rule !== null) c.rule = rule;
    out.push(c);
  }
  return out.sort(
    (a, b) => Number(b.meetsThreshold) - Number(a.meetsThreshold) || b.prs.length - a.prs.length || b.findings.total - a.findings.total || cmp(a.id, b.id),
  );
}

/** Missed issues (L-2 "missed issue"), clustered by location pattern. */
export function clusterMissed(repo: string, locations: readonly MissedLocation[], minPrs: number): MissedCluster[] {
  const by = new Map<string, MissedLocation[]>();
  for (const l of locations) {
    const p = locationPattern(l.path);
    by.set(p, [...(by.get(p) ?? []), l]);
  }
  const out: MissedCluster[] = [];
  for (const [pattern, ls] of by) {
    const prs = uniqSorted(ls.map((l) => l.prNumber));
    out.push({
      id: shortId(`${repo}\nmissed\n${pattern}`),
      pattern,
      prs,
      count: ls.length,
      droppedNearby: ls.filter((l) => l.droppedNearby).length,
      meetsThreshold: prs.length >= minPrs,
      action: "focus-on",
      listed: [...ls].sort((a, b) => b.prNumber - a.prNumber || cmp(a.path, b.path) || (a.startLine ?? 0) - (b.startLine ?? 0)).slice(0, MAX_LISTED),
    });
  }
  return out.sort((a, b) => Number(b.meetsThreshold) - Number(a.meetsThreshold) || b.prs.length - a.prs.length || b.count - a.count || cmp(a.id, b.id));
}

/**
 * Shared lessons (L-3 level 5, R-9): the same outcome, category and place
 * (first directory and kind of file) at the threshold in two or more
 * repositories, for a cluster whose action is a `REVIEW.md` line; missed
 * issues by place alone. The cited rule is not compared: each repository
 * cites its own `REVIEW.md` (Q-70).
 */
export function sharedLessons(repos: readonly LearnRepo[], rulesRepo?: string): SharedLesson[] {
  const by = new Map<string, SharedLesson>();
  const add = (key: string, base: Omit<SharedLesson, "id" | "repos">, repo: string, cluster: string, prs: number) => {
    const l = by.get(key) ?? { id: shortId(`shared\n${key}`), ...base, repos: [] };
    if (!l.repos.some((r) => r.repo === repo)) l.repos.push({ repo, cluster, prs });
    by.set(key, l);
  };
  for (const r of repos) {
    for (const c of r.clusters) {
      if (!c.meetsThreshold || !(DRAFTABLE_ACTIONS as readonly string[]).includes(c.action)) continue;
      add(JSON.stringify(["outcomes", c.outcome, c.category, c.pattern]), { kind: "outcomes", outcome: c.outcome, category: c.category, pattern: c.pattern, action: c.action }, r.repo, c.id, c.prs.length);
    }
    for (const m of r.missed) {
      if (!m.meetsThreshold) continue;
      add(JSON.stringify(["missed", m.pattern]), { kind: "missed", pattern: m.pattern, action: "focus-on" }, r.repo, m.id, m.prs.length);
    }
  }
  const target = rulesRepo === undefined ? undefined : `${rulesRepo}:org/REVIEW.md`;
  return [...by.values()]
    .filter((l) => l.repos.length >= 2)
    .map((l) => ({ ...l, repos: [...l.repos].sort((a, b) => cmp(a.repo, b.repo)), ...(target === undefined ? {} : { target }) }))
    .sort((a, b) => b.repos.length - a.repos.length || b.repos.reduce((n, r) => n + r.prs, 0) - a.repos.reduce((n, r) => n + r.prs, 0) || cmp(a.id, b.id));
}

/** The outcomes `buildLearnReport` selects for a repository: decided at or after `since`. */
export function selectOutcomes(outcomes: readonly PrOutcomes[], since?: string): Entry[] {
  const from = sinceMs(since);
  const out: Entry[] = [];
  for (const o of [...outcomes].sort((a, b) => a.prNumber - b.prNumber)) {
    for (const f of o.findings) {
      if (f.outcome === undefined) continue;
      if (from > -Infinity && (f.at === undefined || Number.isNaN(Date.parse(f.at)) || Date.parse(f.at) < from)) continue;
      out.push({ pr: o.prNumber, f });
    }
  }
  return out;
}

export function buildLearnReport(input: LearnInput): LearnReport {
  const minPrs = input.minPrs ?? LEARN_MIN_PRS;
  if (!Number.isInteger(minPrs) || minPrs < 1) throw new Error(`invalid minPrs: ${minPrs}`);
  const from = sinceMs(input.since);
  let newest = 0;
  const seen = (t: string) => {
    const n = Date.parse(t);
    if (Number.isFinite(n) && n > newest) newest = n;
  };
  const repos: LearnRepo[] = [];
  for (const r of [...input.repos].sort((a, b) => cmp(a.repo, b.repo))) {
    for (const o of r.outcomes) seen(o.generatedAt);
    for (const m of r.metrics) seen(m.generatedAt);
    const entries = selectOutcomes(r.outcomes, input.since);
    const missed: MissedLocation[] = [];
    for (const m of [...r.metrics].sort((a, b) => a.prNumber - b.prNumber)) {
      if (m.state === "open") continue;
      const end = m.timings.endedAt === undefined ? NaN : Date.parse(m.timings.endedAt);
      if (from > -Infinity && (Number.isNaN(end) || end < from)) continue;
      for (const l of m.missed.locations) missed.push({ prNumber: m.prNumber, ...l });
    }
    const learnRepo: LearnRepo = {
      repo: r.repo,
      selected: {
        outcomes: entries.length,
        counted: entries.filter((e) => countsTowardThreshold(e.f)).length,
        missed: missed.length,
        prs: new Set([...entries.map((e) => e.pr), ...missed.map((m) => m.prNumber)]).size,
      },
      clusters: clusterOutcomes(r.repo, entries, minPrs),
      missed: clusterMissed(r.repo, missed, minPrs),
    };
    if (r.reviewMd !== undefined) {
      learnRepo.rules = buildRulesData({
        reviewMd: r.reviewMd,
        sha256: createHash("sha256").update(r.reviewMd, "utf8").digest("hex"),
        outcomes: r.outcomes,
        records: r.records ?? [],
        ...(input.pruneDays === undefined ? {} : { pruneDays: input.pruneDays }),
      });
    }
    if (r.proposals !== undefined) learnRepo.proposals = r.proposals;
    repos.push(learnRepo);
  }
  const report: LearnReport = {
    tool: RUN_RECORD_TOOL,
    toolVersion: input.toolVersion,
    repo: repos.map((r) => r.repo).join(","),
    generatedAt: new Date(newest).toISOString(),
    kind: "learn",
    schemaVersion: LEARN_SCHEMA_VERSION,
    name: input.name,
    minPrs,
    repos,
  };
  if (input.since !== undefined) report.since = new Date(from).toISOString().slice(0, 10);
  if (input.rulesRepo !== undefined) {
    if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(input.rulesRepo)) throw new Error(`invalid rules repository: ${JSON.stringify(input.rulesRepo)}`);
    report.rulesRepo = input.rulesRepo;
  }
  const shared = sharedLessons(repos, input.rulesRepo);
  if (shared.length > 0) report.shared = shared;
  return report;
}

// ---- Markdown ------------------------------------------------------------------

const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** A link to a PR or one of its review threads, built only from checked parts. */
export function threadLink(serverUrl: string, repo: string, pr: number, commentId?: string): string {
  const label = commentId === undefined ? `PR ${pr}` : `PR ${pr} thread`;
  if (!REPO_RE.test(repo) || !Number.isSafeInteger(pr) || pr < 1) return label;
  const anchor = commentId !== undefined && /^[1-9][0-9]{0,19}$/.test(commentId) ? `#discussion_r${commentId}` : "";
  return `[${label}](${serverUrl}/${repo}/pull/${pr}${anchor})`;
}

/** The server URL for links: https, no path, no credentials. */
export function checkServerUrl(url: string): string {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "" || (u.pathname !== "/" && u.pathname !== "")) {
    throw new Error(`server URL must be https://host with no path: ${url}`);
  }
  return u.origin;
}

function lines(start: number | undefined, end: number | undefined): string {
  if (start === undefined) return "whole file";
  return end === undefined || end === start ? `line ${start}` : `lines ${start}–${end}`;
}

const TAG_TEXT = { important: "Important", nit: "Nit", "pre-existing": "Pre-existing" } as const;
const pct = (s: number) => `${Math.round(s * 100)}%`;

function clusterRow(c: Cluster): string[] {
  return [
    untrustedCell(c.id),
    c.outcome,
    c.category,
    c.rule === undefined ? "–" : untrustedCell(c.rule),
    untrustedCell(c.pattern),
    `${c.prs.length} (${c.prsAll.length})`,
    `${c.findings.counted} of ${c.findings.total}`,
    pct(c.mechanizableShare),
  ];
}

function clusterDetails(c: Cluster, repo: string, serverUrl: string): string[] {
  const head = `#### ${untrustedCell(c.id)}: ${ACTION_TEXT[c.action]}`;
  const out = [
    head,
    "",
    `${c.findings.total} ${c.outcome} finding(s) of category ${c.category}${c.rule === undefined ? ", citing no rule" : `, citing ${untrustedCell(c.rule)}`}, in ${untrustedCell(c.pattern)}: ` +
      `${c.prs.length} PR(s) counted${c.prsAll.length > c.prs.length ? ` of ${c.prsAll.length}` : ""}; ${pct(c.mechanizableShare)} marked mechanizable; ` +
      `${pct(c.groupFixedShare)} of the group's decided findings fixed.`,
    "",
  ];
  for (const f of c.listed.slice(0, MARKDOWN_LISTED)) {
    const who = f.actorRole === undefined ? "" : `, ${f.actorRole}${f.counted ? "" : " (not counted)"}`;
    out.push(`- ${threadLink(serverUrl, repo, f.prNumber, f.commentId)}: ${untrustedCell(f.path)}, ${lines(f.startLine, f.endLine)}, ${TAG_TEXT[f.tag]}${who}${f.reason === undefined ? "" : `: ${untrustedCell(f.reason)}`}`);
  }
  if (c.findings.total > MARKDOWN_LISTED) out.push(`- ${c.findings.total - Math.min(MARKDOWN_LISTED, c.listed.length)} more in the JSON`);
  out.push("");
  return out;
}

function mixCells(m: RulesData["lines"][number]["mix"]): string[] {
  return [String(m.fixed), String(m.wrong), String(m.intentional), String(m.notWorthIt), String(m.unlabelled), String(m.open)];
}

/** L-6: per-line citations and outcome mix, prune candidates, unmatched citations, the spot-check. */
function rulesMarkdown(d: RulesData, repo: string, server: string): string[] {
  const out: string[] = ["### `REVIEW.md` lines (L-6)", ""];
  out.push(
    `Of the default branch's \`REVIEW.md\` (SHA-256 ${d.sha256.slice(0, 12)}): how often each line was cited by a published finding, and those findings' outcomes. ` +
      `The window is the last ${d.window.days} days${d.window.start === undefined ? "" : ` (from ${d.window.start.slice(0, 10)})`}.`,
    "",
  );
  const shown = d.lines.filter((l) => l.kind === "item" || l.citations > 0);
  if (shown.length > 0) {
    out.push(
      ...markdownTable(
        ["Line", "Cited (in window)", "PRs", "Fixed", "Wrong", "Intentional", "Not worth it", "Unlabelled", "Open", "Last cited"],
        shown.map((l) => [
          `${untrustedCell(l.label)}${l.ci ? " (CI)" : ""}${l.citable ? "" : " ¹"}`,
          `${l.citations} (${l.citationsInWindow})`,
          String(l.prs),
          ...mixCells(l.mix),
          l.lastCited === undefined ? "–" : l.lastCited.slice(0, 10),
        ]),
      ),
    );
    if (shown.some((l) => !l.citable)) out.push("¹ In a section that prevents or frames findings; never a prune candidate.", "");
  } else {
    out.push("The file has no list items and no line was cited.", "");
  }
  if (!d.window.covered) {
    out.push(`No prune candidates: the store's runs do not reach back ${d.window.days} days.`, "");
  } else if (d.pruneCandidates.length > 0) {
    out.push(`**Prune candidates** (not cited in ${d.window.days} days; owners decide): ${d.pruneCandidates.map(untrustedCell).join(", ")}.`, "");
  } else {
    out.push(`No prune candidates: every line that can be cited was cited in the last ${d.window.days} days.`, "");
  }
  const ci = d.lines.filter((l) => l.ci);
  if (ci.length > 0) out.push(`Lines marked (CI), waiting for a check (L-3): ${ci.map((l) => untrustedCell(l.label)).join(", ")}.`, "");
  if (d.unmatched.length > 0) {
    out.push(`Citations that match no line (renamed headings, or the model citing what is not there): ${d.unmatched.slice(0, 20).map((u) => `${untrustedCell(u.ref)} × ${u.count}`).join(", ")}.`, "");
  }
  if (d.otherFiles.length > 0) out.push(`Citations of other files: ${d.otherFiles.slice(0, 20).map((u) => `${untrustedCell(u.file)} × ${u.count}`).join(", ")}.`, "");
  if (d.spotCheck.length > 0) {
    out.push("#### Spot-check: does the reviewer follow `REVIEW.md`? (RP D5)", "", "The newest reviews in the window, with the lines their findings cited.", "");
    for (const s of d.spotCheck) {
      const cited = s.lines.length === 0 ? "no line" : s.lines.map(untrustedCell).join(", ");
      out.push(`- ${threadLink(server, repo, s.prNumber)}, run ${untrustedCell(s.runId)} on ${s.startedAt.slice(0, 10)}: ${s.published} published; cited ${cited}${s.citingNone > 0 ? `; ${s.citingNone} cited no line` : ""}`);
    }
    out.push("");
  }
  return out;
}

function proposalsMarkdown(p: ProposalStats): string[] {
  const decided = p.merged + p.closedUnmerged;
  const out = ["### Learn PRs (L-8)", ""];
  out.push(
    `${p.open} open, ${p.merged} merged, ${p.closedUnmerged} closed unmerged` +
      (p.acceptance === undefined ? "." : `: ${pct(p.acceptance)} accepted.`) +
      (p.acceptance !== undefined && p.acceptance < MIN_ACCEPTANCE && decided >= 2 ? ` Below ${pct(MIN_ACCEPTANCE)}: retune the learn job or switch it off (L-8).` : ""),
    "",
  );
  return out;
}

export interface LearnMarkdownOptions {
  /** For links to PRs and threads; default https://github.com. */
  serverUrl?: string;
}

/** One repository's part of the report, from its `##` heading on. */
export function renderLearnRepoMarkdown(r: LearnReport, repo: LearnRepo, o: LearnMarkdownOptions = {}): string[] {
  const server = checkServerUrl(o.serverUrl ?? "https://github.com");
  const out: string[] = [`## ${untrustedCell(repo.repo)}`, ""];
  const s = repo.selected;
  const above = repo.clusters.filter((c) => c.meetsThreshold);
  const missedAbove = repo.missed.filter((m) => m.meetsThreshold);
  out.push(
    `${s.outcomes} decided finding(s), ${s.counted} counted, and ${s.missed} missed issue(s), from ${s.prs} PR(s). ` +
      `${above.length + missedAbove.length} cluster(s) span at least ${r.minPrs} PRs.`,
    "",
  );
  const actionable = above.filter((c) => c.action !== "none" && c.action !== "check-candidate");
  if (actionable.length > 0) {
    out.push("### Proposed actions (L-4)", "");
    out.push(...markdownTable(["Cluster", "Outcome", "Category", "Rule", "Where", "PRs counted (all)", "Findings counted", "Mechanizable"], actionable.map(clusterRow)));
    for (const c of actionable) out.push(...clusterDetails(c, repo.repo, server));
  }
  const checks = above.filter((c) => c.action === "check-candidate");
  if (checks.length > 0) {
    out.push("### Check candidates (L-5)", "", "Mostly fixed and mostly mechanizable: a lint rule or a script could catch these instead of the model.", "");
    out.push(...markdownTable(["Cluster", "Outcome", "Category", "Rule", "Where", "PRs counted (all)", "Findings counted", "Mechanizable"], checks.map(clusterRow)));
    for (const c of checks) out.push(...clusterDetails(c, repo.repo, server));
  }
  if (missedAbove.length > 0) {
    out.push("### Missed issues (L-4: “Focus on”)", "", "Human threads that led to a change where the bot published nothing nearby, by place.", "");
    out.push(
      ...markdownTable(
        ["Cluster", "Where", "PRs", "Threads", "Bot had dropped a finding there"],
        missedAbove.map((m) => [untrustedCell(m.id), untrustedCell(m.pattern), String(m.prs.length), String(m.count), String(m.droppedNearby)]),
      ),
    );
    for (const m of missedAbove) {
      out.push(`#### ${untrustedCell(m.id)}: ${ACTION_TEXT["focus-on"]}`, "");
      for (const l of m.listed.slice(0, MARKDOWN_LISTED)) {
        out.push(`- ${threadLink(server, repo.repo, l.prNumber)}: ${untrustedCell(l.path)}, ${lines(l.startLine, l.endLine)}${l.droppedNearby ? ", the bot had dropped a finding there" : ""}`);
      }
      if (m.count > MARKDOWN_LISTED) out.push(`- ${m.count - Math.min(MARKDOWN_LISTED, m.listed.length)} more in the JSON`);
      out.push("");
    }
  }
  if (repo.rules !== undefined) out.push(...rulesMarkdown(repo.rules, repo.repo, server));
  if (repo.proposals !== undefined) out.push(...proposalsMarkdown(repo.proposals));
  const quiet = above.filter((c) => c.action === "none").length;
  const below = repo.clusters.length - above.length + repo.missed.length - missedAbove.length;
  const tail: string[] = [];
  if (quiet > 0) tail.push(`${quiet} cluster(s) of fixed findings need nothing`);
  if (below > 0) tail.push(`${below} cluster(s) below the threshold are in the JSON`);
  if (above.length + missedAbove.length === 0) tail.unshift("No cluster reaches the threshold");
  if (tail.length > 0) out.push(`${tail.join("; ")}.`, "");
  return out;
}

export function renderLearnMarkdown(r: LearnReport, o: LearnMarkdownOptions = {}): string {
  const out: string[] = [
    `# review-bot learn: ${untrustedCell(`ai-review/${r.name}`)}`,
    "",
    `Data as of ${r.generatedAt}, rebuilt from the store alone${r.since === undefined ? "" : `, outcomes from ${r.since}`}. ` +
      `A cluster is findings with the same outcome, category, first cited rule and place (first directory and kind of file); ` +
      `it counts when it spans at least ${r.minPrs} PRs. Only maintainers' replies count; a fix counts whoever decided it (L-8). ` +
      "Actions are suggestions: a person writes or approves every change (Q-7).",
    "",
  ];
  if (r.repos.length === 0) out.push("No repositories in the store for this reviewer.", "");
  if (r.shared !== undefined && r.shared.length > 0) out.push(...sharedMarkdown(r));
  for (const repo of r.repos) out.push(...renderLearnRepoMarkdown(r, repo, o));
  return `${out.join("\n").trimEnd()}\n`;
}

function sharedMarkdown(r: LearnReport): string[] {
  const where =
    r.rulesRepo === undefined
      ? "the organization's rules repository (`org/REVIEW.md`, R-9) or the shared guidelines' source-of-truth repository"
      : `${untrustedCell(r.rulesRepo)}: \`org/REVIEW.md\``;
  const out = [
    "## Shared lessons (L-3 level 5)",
    "",
    `The same kind of comment at the threshold in two or more repositories. Such a lesson belongs in ${where}, not in each repository's \`REVIEW.md\`.`,
    "",
  ];
  out.push(
    ...markdownTable(
      ["Lesson", "Action", "Outcome", "Category", "Where", "Repositories (cluster, PRs)"],
      r.shared!.map((l) => [
        untrustedCell(l.id),
        ACTION_TEXT[l.action],
        l.outcome ?? "missed",
        l.category ?? "",
        untrustedCell(l.pattern),
        l.repos.map((x) => `${untrustedCell(x.repo)} (${untrustedCell(x.cluster)}, ${x.prs})`).join(", "),
      ]),
    ),
  );
  return out;
}

/** A learn report holding only `repo`'s entry (for its issue and its files). */
export function learnReportFor(r: LearnReport, repo: string): LearnReport {
  const entry = r.repos.find((x) => x.repo === repo);
  if (entry === undefined) throw new Error(`no ${repo} in the learn report`);
  const { shared, ...rest } = r;
  const mine = (shared ?? []).filter((l) => l.repos.some((x) => x.repo === repo));
  return { ...rest, repo, repos: [entry], ...(mine.length === 0 ? {} : { shared: mine }) };
}

/** The hidden first line that marks a repository's report issue (L-8: one per repository and reviewer). */
export function learnIssueMarker(repo: string, name: string): string {
  if (!REPO_RE.test(repo)) throw new Error(`invalid repository: ${JSON.stringify(repo)}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(name)) throw new Error(`invalid reviewer name: ${JSON.stringify(name)}`);
  return `<!-- review-bot:learn-report repo=${repo} name=${name} -->`;
}

export function learnIssueTitle(repo: string, name: string): string {
  return `review-bot learn: ${repo} (ai-review/${name})`;
}

export interface LearnIssue {
  title: string;
  body: string;
}

/** Cut Markdown at a line boundary to at most `max` characters, saying where the rest is. */
export function capMarkdown(md: string, max: number, rest: string): string {
  if (md.length <= max) return md;
  const note = `\n\n*Cut at GitHub's size limit. ${rest}*\n`;
  const cut = md.slice(0, Math.max(0, max - note.length));
  const nl = cut.lastIndexOf("\n");
  return `${(nl > 0 ? cut.slice(0, nl) : cut).trimEnd()}${note}`;
}

/**
 * The report issue of one repository (L-1, L-4): its learn report and, when
 * given, its Loop A report (R-3 step 4), under the hidden marker. The body is
 * inert apart from our own links (H-51) and capped below GitHub's limit.
 */
export function renderLearnIssue(r: LearnReport, repo: string, o: LearnMarkdownOptions & { loopMarkdown?: string; fullReportAt?: string } = {}): LearnIssue {
  const one = learnReportFor(r, repo);
  const parts = [learnIssueMarker(repo, r.name), renderLearnMarkdown(one, o).trimEnd()];
  if (o.loopMarkdown !== undefined) parts.push("---", o.loopMarkdown.trimEnd());
  const body = capMarkdown(`${parts.join("\n\n")}\n`, MAX_ISSUE_BODY, o.fullReportAt === undefined ? "The JSON has everything." : `The full report is ${untrustedCell(o.fullReportAt)} in the reports repository.`);
  return { title: learnIssueTitle(repo, r.name), body };
}
