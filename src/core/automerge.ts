/**
 * Auto-merge rules (R-10): which PRs a rule would let merge without a
 * person, decided by code (P-1). The review never approves (P-8); it
 * computes an *eligibility verdict* per head SHA from mechanical conditions
 * and the review's result, and the PR state job carries it out for a rule
 * with `mode: act` (D-10, Q-23, core/pr-state.ts). No model is asked whether
 * a PR is safe to merge: the model
 * contributes only its findings. Pure: the caller parses the YAML and
 * supplies the facts.
 *
 * Rules sit in `automerge.yaml` at the same three levels as guards: the
 * rules repository's `org/` and `repos/<name>/` (R-9) and the reviewed
 * repository's `.review/automerge.yaml` on the base branch (D-7). Every
 * level's rules apply; a file that cannot be read contributes none, which
 * can only make fewer PRs eligible (Q-72).
 *
 * ```yaml
 * rules:
 *   - id: docs
 *     mode: shadow            # default; "act" only through a merged change
 *     paths: ["docs/**", "*.md"]
 *     maxFiles: 10
 *     maxChangedLines: 200
 *   - id: dependabot-go
 *     dependencyBump: true    # every changed path is a dependency file
 *     authors: ["dependabot[bot]"]
 *     outsideContributors: true
 *     labels: ["dependencies"]
 *   - id: dependabot-go-unreviewed
 *     withoutReview: true     # no review needed; see below
 *     dependencyBump: true
 *     paths: ["go.mod", "go.sum"]
 *     authors: ["dependabot[bot]"]
 *     outsideContributors: true
 * ```
 *
 * A PR is eligible when no blocker holds and at least one rule's every
 * condition holds. Blockers, whatever the rules say:
 *
 * - a never-eligible file changes: the rules and guards, workflows and
 *   `.github/`, any `REVIEW.md` or `AGENTS.md`, `CODEOWNERS`, the bot's
 *   configuration (`.review/`), the agent directory, and on the rules
 *   repository itself `org/` and `repos/` (C-3 reviews such a PR under the
 *   old versions, so its review says nothing about the new ones);
 * - a guard at any level matches (R-9, core/guards.ts);
 * - the review: the check did not complete as `success`, an Important
 *   finding was published, a `Needs human:` note was made, a thread is
 *   still open (the bot's earlier findings not verified fixed, and people's
 *   unresolved threads), or required CI did not pass (Q-73).
 *
 * A rule's conditions: every changed path matches its `paths` (or, with
 * `dependencyBump`, the dependency files), at most `maxFiles` files and
 * `maxChangedLines` added plus removed lines, the author in `authors`, every
 * label in `labels`, and an outside contributor only with
 * `outsideContributors: true` (C-4). A rule must set `paths` or
 * `dependencyBump`: the mechanical limit on what it lets in (Q-72).
 *
 * `withoutReview: true` (Q-101) drops one blocker for that rule alone, that
 * the review completed as `success`. Everything else still holds: guards,
 * never-eligible files, required CI, and every thread left open on the PR. It is accepted only together with `dependencyBump: true` and
 * `authors` naming bot accounts, and it passes only when the caller checked
 * what stands in for the review (`AutoMergeFacts.unreviewed`,
 * core/dependency-pr.ts): who made each commit, and what changed inside the
 * dependency files. The review job does not check that, so there such a rule
 * never passes; the PR state job does.
 */
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { type GuardSet, matchGuards } from "./guards.ts";
import { globToRegExp } from "./skip.ts";

export const AUTOMERGE_LEVELS = ["org", "repo", "repository"] as const;
export type AutoMergeLevel = (typeof AUTOMERGE_LEVELS)[number];
export const AUTOMERGE_MODES = ["shadow", "act"] as const;
export type AutoMergeMode = (typeof AUTOMERGE_MODES)[number];

const MAX_LIST = 100;
const Text = Type.String({ minLength: 1, maxLength: 200, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });
const Id = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" });

export const AutoMergeRule = Type.Object(
  {
    id: Id,
    description: Type.Optional(Type.String({ maxLength: 300 })),
    mode: Type.Optional(Type.Enum(AUTOMERGE_MODES)),
    paths: Type.Optional(Type.Array(Text, { minItems: 1, maxItems: MAX_LIST })),
    dependencyBump: Type.Optional(Type.Boolean()),
    maxFiles: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
    maxChangedLines: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
    authors: Type.Optional(Type.Array(Text, { minItems: 1, maxItems: MAX_LIST })),
    labels: Type.Optional(Type.Array(Text, { minItems: 1, maxItems: MAX_LIST })),
    outsideContributors: Type.Optional(Type.Boolean()),
    withoutReview: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type AutoMergeRule = Static<typeof AutoMergeRule>;

export const AutoMergeFile = Type.Object({ rules: Type.Array(AutoMergeRule, { maxItems: 50 }) }, { additionalProperties: false });
export type AutoMergeFile = Static<typeof AutoMergeFile>;

export interface PlacedRule extends AutoMergeRule {
  level: AutoMergeLevel;
  source: string;
}

export interface RuleSet {
  /** Organization first, then central per-repository, then the repository's own; file order within. */
  rules: PlacedRule[];
  /** Files that could not be read; they contribute no rule. */
  errors: Array<{ source: string; error: string }>;
}

export interface RuleInput {
  level: AutoMergeLevel;
  source: string;
  value: unknown;
  parseError?: string;
}

/** Schema errors of a parsed `automerge.yaml`, empty when it is valid. */
export function autoMergeFileErrors(value: unknown): string[] {
  const errors = [...Value.Errors(AutoMergeFile, value)].map((e) => `${e.instancePath || "/"}: ${e.message}`);
  if (errors.length > 0) return errors.slice(0, 5);
  const seen = new Set<string>();
  for (const r of (value as AutoMergeFile).rules) {
    if (seen.has(r.id)) return [`rule id ${r.id} appears twice`];
    seen.add(r.id);
    if (r.paths === undefined && r.dependencyBump !== true) return [`rule ${r.id} sets neither paths nor dependencyBump: every rule needs a mechanical limit on what it lets in (R-10)`];
    if (r.withoutReview === true) {
      if (r.dependencyBump !== true) return [`rule ${r.id} sets withoutReview without dependencyBump: only a dependency bump may merge without a review (Q-101)`];
      if (r.authors === undefined || !r.authors.every((a) => /^[^[\]]+\[bot\]$/i.test(a))) return [`rule ${r.id} sets withoutReview, so authors must name bot accounts only, such as dependabot[bot] (Q-101)`];
    }
  }
  return [];
}

const LEVEL_ORDER: Record<AutoMergeLevel, number> = { org: 0, repo: 1, repository: 2 };

export function mergeAutoMergeRules(inputs: readonly RuleInput[]): RuleSet {
  const set: RuleSet = { rules: [], errors: [] };
  for (const f of [...inputs].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level])) {
    const errors = f.parseError !== undefined ? [f.parseError] : autoMergeFileErrors(f.value);
    if (errors.length > 0) {
      set.errors.push({ source: f.source, error: errors.join("; ") });
      continue;
    }
    for (const r of (f.value as AutoMergeFile).rules) set.rules.push({ ...r, level: f.level, source: f.source });
  }
  return set;
}

/**
 * Paths no rule may merge (R-10 "never eligible"), in `REVIEW.md`'s glob
 * dialect: a name without `/` matches at any depth. Not `.pi/`: the bot
 * never loads a PR's `.pi/` (C-3), so it is the developers' own pi
 * configuration, not the bot's (Q-75).
 */
export const NEVER_ELIGIBLE = [
  ".github/**",
  ".review/**",
  "REVIEW.md",
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  "CODEOWNERS",
] as const;

export interface NeverEligibleOptions {
  /** The operator's agent directory as a path in this repository, when known. */
  agentDirPath?: string;
  /** Extra globs from the operator's settings. */
  extra?: readonly string[];
  /** The reviewed repository is the rules repository (R-9): `org/` and `repos/` are rules. */
  isRulesRepo?: boolean;
}

/** The changed paths no rule may merge, each with the glob that caught it. */
export function neverEligible(paths: readonly string[], o: NeverEligibleOptions = {}): Array<{ path: string; glob: string }> {
  const globs = [...NEVER_ELIGIBLE, ...(o.extra ?? []), ...(o.agentDirPath === undefined ? [] : [`/${o.agentDirPath.replace(/^\/+|\/+$/g, "")}/**`]), ...(o.isRulesRepo ? ["/org/**", "/repos/**"] : [])];
  const res = globs.map((g) => ({ g, re: globToRegExp(g) }));
  const out: Array<{ path: string; glob: string }> = [];
  for (const p of paths) {
    const hit = res.find((r) => r.re.test(p));
    if (hit !== undefined) out.push({ path: p, glob: hit.g });
  }
  return out;
}

/** Authors with write access by GitHub's association; anyone else is an outside contributor (C-4). Unknown counts as outside. */
export const INSIDE_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"] as const;

export interface AutoMergeFacts {
  repo: string;
  headSha: string;
  author: string;
  /** GitHub's `author_association`; undefined when not known (treated as outside). */
  authorAssociation?: string | undefined;
  labels: readonly string[];
  /** Every changed path, new and old names; undefined when the diff was not read (a skip before it). */
  paths?: readonly string[];
  /** Files in the diff, and added plus removed lines. */
  size?: { files: number; changedLines: number };
  /** The dependency files of a bump, the skip configuration's list. */
  dependencyPaths: readonly string[];
  never: NeverEligibleOptions;
  /** What the gate knew about CI (C-9); undefined when no gate ran. */
  ci?: string | undefined;
  review: {
    conclusion: "success" | "skipped" | "neutral";
    /** Important findings published this round (inline or in the summary). */
    important: number;
    needsHuman: number;
    /** The bot's earlier findings not verified fixed, and people's unresolved threads. */
    openThreads: number;
    /** Why the review cannot be relied on, beyond its conclusion; like it, no obstacle to a `withoutReview` rule. */
    problems?: readonly string[];
  };
  /**
   * What stands in for a review under a `withoutReview` rule: problems found
   * in the commits and the dependency files, empty when both were checked
   * and are fine. Undefined: not checked, so no such rule passes.
   */
  unreviewed?: { problems: readonly string[] };
}

const Placed = { id: Type.String(), level: Type.Enum(AUTOMERGE_LEVELS), source: Type.String() };

export const AutoMergeVerdict = Type.Object(
  {
    headSha: Type.String(),
    eligible: Type.Boolean(),
    /** The rule that would merge it: an `act` rule before a `shadow` one, then level and file order. */
    rule: Type.Optional(Type.Object({ ...Placed, mode: Type.Enum(AUTOMERGE_MODES) }, { additionalProperties: false })),
    /** What stops every rule (never-eligible files, guards, the review). */
    blockers: Type.Array(Type.String()),
    rules: Type.Array(Type.Object({ ...Placed, mode: Type.Enum(AUTOMERGE_MODES), eligible: Type.Boolean(), failed: Type.Array(Type.String()) }, { additionalProperties: false })),
    guards: Type.Object(
      {
        checked: Type.Integer({ minimum: 0 }),
        matched: Type.Array(Type.Object({ ...Placed, level: Type.String(), why: Type.Array(Type.String()) }, { additionalProperties: false })),
      },
      { additionalProperties: false },
    ),
    /** Rule and guard files that could not be read. */
    errors: Type.Array(Type.Object({ source: Type.String(), error: Type.String() }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);
export type AutoMergeVerdict = Static<typeof AutoMergeVerdict>;

const lower = (s: string) => s.toLowerCase();
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** The eligibility verdict for one head SHA (R-10). Pure and deterministic. */
export function evaluateAutoMerge(rules: RuleSet, guards: GuardSet, f: AutoMergeFacts): AutoMergeVerdict {
  const blockers: string[] = [];
  const paths = f.paths;
  if (paths === undefined) blockers.push("the diff was not read (the review was skipped before it)");
  else {
    const never = neverEligible(paths, f.never);
    if (never.length > 0) blockers.push(`changes ${never.slice(0, 5).map((n) => `${n.path} (${n.glob})`).join(", ")}${never.length > 5 ? ` and ${never.length - 5} more` : ""}, which no rule may merge`);
  }
  const matched = matchGuards(guards, { repo: f.repo, author: f.author, paths: paths ?? [] });
  for (const m of matched) blockers.push(`guard ${m.guard.id} (${m.guard.source}): ${m.why.join("; ")}`);
  const r = f.review;
  const reviewBlockers = [...(r.conclusion === "success" ? [] : [`the review completed ${r.conclusion}, not success`]), ...(r.problems ?? [])];
  if (r.important > 0) blockers.push(`${plural(r.important, "Important finding")} published`);
  if (r.needsHuman > 0) blockers.push(`${plural(r.needsHuman, "Needs human note")}`);
  if (r.openThreads > 0) blockers.push(`${plural(r.openThreads, "open thread")}`);
  if (f.ci !== "passed") blockers.push(f.ci === undefined ? "no CI result from the gate" : `required CI is ${f.ci}, not passed`);

  const outside = f.authorAssociation === undefined || !(INSIDE_ASSOCIATIONS as readonly string[]).includes(f.authorAssociation.toUpperCase());
  const depRes = f.dependencyPaths.map(globToRegExp);
  const labels = new Set(f.labels.map(lower));
  const results = rules.rules.map((rule) => {
    const failed: string[] = [];
    if (paths !== undefined) {
      if (rule.paths !== undefined) {
        const res = rule.paths.map(globToRegExp);
        const out = paths.filter((p) => !res.some((re) => re.test(p)));
        if (out.length > 0) failed.push(`${out.slice(0, 3).join(", ")}${out.length > 3 ? ` and ${out.length - 3} more` : ""} outside its paths`);
      }
      if (rule.dependencyBump === true) {
        const out = paths.filter((p) => !depRes.some((re) => re.test(p)));
        if (out.length > 0) failed.push(`${out.slice(0, 3).join(", ")}${out.length > 3 ? ` and ${out.length - 3} more` : ""} not a dependency file`);
      }
      if (paths.length === 0) failed.push("no changed files");
    } else {
      failed.push("no diff");
    }
    if (rule.maxFiles !== undefined && (f.size === undefined || f.size.files > rule.maxFiles)) failed.push(`more than ${rule.maxFiles} files`);
    if (rule.maxChangedLines !== undefined && (f.size === undefined || f.size.changedLines > rule.maxChangedLines)) failed.push(`more than ${rule.maxChangedLines} changed lines`);
    if (rule.authors !== undefined && !rule.authors.some((a) => lower(a) === lower(f.author))) failed.push(`author ${f.author} not allowed`);
    if (rule.labels !== undefined) {
      const missing = rule.labels.filter((l) => !labels.has(lower(l)));
      if (missing.length > 0) failed.push(`missing label ${missing.join(", ")}`);
    }
    if (outside && rule.outsideContributors !== true) failed.push(`author is an outside contributor (${f.authorAssociation ?? "association unknown"})`);
    if (rule.withoutReview === true) failed.push(...(f.unreviewed === undefined ? ["withoutReview: the commits and dependency files were not checked here (the PR state job does)"] : f.unreviewed.problems));
    return { id: rule.id, level: rule.level, source: rule.source, mode: rule.mode ?? "shadow", eligible: failed.length === 0, failed };
  });
  // The review's result stops every rule but one that opted out of it (Q-101).
  const passing = results.filter((x, i) => x.eligible && (reviewBlockers.length === 0 || rules.rules[i]!.withoutReview === true));
  // Named only where it is what stops a rule, so the reasons of one that needs no review are not hidden behind it.
  if (passing.length === 0 && (results.some((x) => x.eligible) || !rules.rules.some((x) => x.withoutReview === true))) blockers.push(...reviewBlockers);
  const pick = passing.find((x) => x.mode === "act") ?? passing[0];
  const eligible = blockers.length === 0 && pick !== undefined;
  const verdict: AutoMergeVerdict = {
    headSha: f.headSha,
    eligible,
    blockers,
    rules: results,
    guards: { checked: guards.guards.length, matched: matched.map((m) => ({ id: m.guard.id, level: m.guard.level, source: m.guard.source, why: m.why })) },
    errors: [...rules.errors, ...guards.errors],
  };
  if (eligible) verdict.rule = { id: pick.id, level: pick.level, source: pick.source, mode: pick.mode };
  return verdict;
}

/** One line for the log and the check output: the verdict, the rule and what stopped it. */
export function autoMergeLine(v: AutoMergeVerdict): string {
  if (v.eligible) return `eligible under rule ${v.rule!.id} (${v.rule!.source}, ${v.rule!.mode}); ${v.guards.checked} guard(s) checked, none matched`;
  if (v.rules.length === 0) return "not eligible: no auto-merge rule";
  const why = v.blockers.length > 0 ? v.blockers : v.rules.map((r) => `${r.id}: ${r.failed.join("; ")}`);
  return `not eligible: ${why.join("; ")}`;
}

const AUTO_MERGE_HEADING = "Auto-merge (R-10):";

/**
 * The verdict as the check run states it, when the operator turns
 * publishing on (R-10 step 4, Q-78): one line per fact, with the full head
 * SHA, so the PR state job can read it from the check of the PR's current
 * head (`parseAutoMergeCheckText`). A push makes a new head with a new check, which says
 * nothing until its own review completes: eligibility is withdrawn by
 * construction. The caller passes the text through `safeSummary` (H-51).
 * Each fact stays on its line: file names come from the PR and may hold a
 * line break, which could otherwise write a line of its own here.
 */
export function autoMergeCheckText(v: AutoMergeVerdict): string {
  const lines = [AUTO_MERGE_HEADING, `- head: ${v.headSha}`];
  if (v.eligible) {
    lines.push(`- verdict: eligible`, `- rule: ${v.rule!.id} (${v.rule!.level}, ${v.rule!.source})`, `- mode: ${v.rule!.mode}`);
  } else {
    lines.push("- verdict: not eligible");
    const why = v.blockers.length > 0 ? v.blockers : v.rules.length === 0 ? ["no auto-merge rule"] : v.rules.map((r) => `rule ${r.id}: ${r.failed.join("; ")}`);
    for (const w of why.slice(0, 5)) lines.push(`- because: ${w.length > 200 ? `${w.slice(0, 200)}…` : w}`);
    if (why.length > 5) lines.push(`- and ${why.length - 5} more`);
  }
  lines.push(`- guards: ${v.guards.checked} checked, ${v.guards.matched.length === 0 ? "none matched" : `matched ${v.guards.matched.map((g) => g.id).join(", ")}`}`);
  return lines.map((l) => l.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")).join("\n");
}

/**
 * The verdict an `ai-review/<name>` check's summary ends with, or undefined
 * when it has none or the block is not exactly as `autoMergeCheckText`
 * writes it: `head` and `verdict` once each, first, and only known keys.
 */
export function parseAutoMergeCheckText(summary: string): { headSha: string; eligible: boolean } | undefined {
  const lines = summary.trimEnd().split(/\r?\n/);
  const block = lines.slice(lines.lastIndexOf(AUTO_MERGE_HEADING) + 1);
  if (block.length === lines.length) return undefined;
  const items = block.map((l) => /^- (head|verdict|rule|mode|because|guards|and \d+ more)(?:: (.*))?$/.exec(l));
  if (items.some((m) => m === null)) return undefined;
  const [head, verdict, ...rest] = items;
  if (head?.[1] !== "head" || verdict?.[1] !== "verdict" || rest.some((m) => m![1] === "head" || m![1] === "verdict")) return undefined;
  if (!/^[0-9a-f]{40}$/.test(head[2] ?? "") || !["eligible", "not eligible"].includes(verdict[2] ?? "")) return undefined;
  return { headSha: head[2]!, eligible: verdict[2] === "eligible" };
}
