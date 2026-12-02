/**
 * Guards (R-9 for R-10): conditions under which a PR is never eligible for
 * an auto-merge rule. Pure: the caller parses `guards.yaml` and hands the
 * value here.
 *
 * A guard file may sit at three levels: the rules repository's `org/` and
 * `repos/<name>/` (R-9), and the reviewed repository's own
 * `.review/guards.yaml` on the base branch (D-7). Review guidance takes the
 * most specific level; guards work the other way: **a guard at any level
 * holds**. Merging only adds: there is no key to disable, lift or narrow a
 * guard, an unknown key makes the whole file invalid, and the same id at
 * two levels is two guards. So a repository cannot lift an organization
 * guard (R-9).
 *
 * A file that cannot be read (not YAML, not this schema) does not drop its
 * guards silently: it becomes one guard with no condition, which matches
 * every PR, until it is fixed (fail closed, Q-67).
 *
 * ```yaml
 * guards:
 *   - id: infrastructure
 *     reason: Infrastructure changes need a person.
 *     paths: ["deploy/**", "*.tf"]
 *   - id: agents
 *     authors: ["renovate[bot]", "copilot-swe-agent[bot]"]
 *     paths: ["go.mod"]
 * ```
 *
 * A guard matches a PR when every condition it sets matches (Q-67):
 * `paths` — any changed path (new or old name) matches any glob, in the
 * dialect of `REVIEW.md`'s "Skip these paths" (core/skip.ts), relative to
 * the reviewed repository's root; `authors` — the PR author's login, case
 * ignored; `repos` — the reviewed repository's name (without the owner) or
 * `owner/name`, case ignored. A guard with no condition matches every PR.
 */
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { globToRegExp } from "./skip.ts";

export const GUARD_LEVELS = ["org", "repo", "repository"] as const;
/** `org` and `repo` come from the rules repository (R-9); `repository` is the reviewed repository's own file. */
export type GuardLevel = (typeof GUARD_LEVELS)[number];

export const MAX_GUARDS_PER_FILE = 100;
const MAX_LIST = 100;

const Name = Type.String({ minLength: 1, maxLength: 200, pattern: "^[^\\u0000-\\u001f\\u007f]+$" });

export const Guard = Type.Object(
  {
    id: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$" }),
    reason: Type.Optional(Type.String({ maxLength: 300 })),
    paths: Type.Optional(Type.Array(Name, { minItems: 1, maxItems: MAX_LIST })),
    authors: Type.Optional(Type.Array(Name, { minItems: 1, maxItems: MAX_LIST })),
    repos: Type.Optional(Type.Array(Name, { minItems: 1, maxItems: MAX_LIST })),
  },
  { additionalProperties: false },
);
export type Guard = Static<typeof Guard>;

export const GuardFile = Type.Object(
  { guards: Type.Array(Guard, { maxItems: MAX_GUARDS_PER_FILE }) },
  { additionalProperties: false },
);
export type GuardFile = Static<typeof GuardFile>;

/** A guard with where it came from. */
export interface PlacedGuard extends Guard {
  level: GuardLevel;
  /** The file, as the run record names it (`rules:org/guards.yaml`, `.review/guards.yaml`). */
  source: string;
  /** Set on the guard that stands in for an unreadable file. */
  invalid?: string;
}

export interface GuardSet {
  /** Organization first, then central per-repository, then the repository's own; file order within. */
  guards: PlacedGuard[];
  /** Files that could not be read; each also holds as a guard on every PR. */
  errors: Array<{ source: string; error: string }>;
}

export interface GuardInput {
  level: GuardLevel;
  source: string;
  /** The parsed YAML, or an error from parsing it. */
  value: unknown;
  parseError?: string;
}

/** Schema errors of a parsed guard file, empty when it is valid. */
export function guardFileErrors(value: unknown): string[] {
  const errors = [...Value.Errors(GuardFile, value)].map((e) => `${e.instancePath || "/"}: ${e.message}`);
  if (errors.length > 0) return errors.slice(0, 5);
  const seen = new Set<string>();
  for (const g of (value as GuardFile).guards) {
    if (seen.has(g.id)) return [`guard id ${g.id} appears twice`];
    seen.add(g.id);
  }
  return [];
}

const LEVEL_ORDER: Record<GuardLevel, number> = { org: 0, repo: 1, repository: 2 };

/** Merge guard files of every level (R-9): a guard at any level holds; an unreadable file holds as a guard on everything. */
export function mergeGuards(inputs: readonly GuardInput[]): GuardSet {
  const set: GuardSet = { guards: [], errors: [] };
  const ordered = [...inputs].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]);
  for (const f of ordered) {
    const errors = f.parseError !== undefined ? [f.parseError] : guardFileErrors(f.value);
    if (errors.length > 0) {
      const error = errors.join("; ");
      set.errors.push({ source: f.source, error });
      set.guards.push({ id: "unreadable-guard-file", level: f.level, source: f.source, reason: `${f.source} could not be read, so it holds for every PR until it is fixed`, invalid: error });
      continue;
    }
    for (const g of (f.value as GuardFile).guards) set.guards.push({ ...g, level: f.level, source: f.source });
  }
  return set;
}

export interface GuardSubject {
  /** owner/name */
  repo: string;
  author: string;
  /** Every changed path, new and old names. */
  paths: readonly string[];
}

export interface GuardMatch {
  guard: PlacedGuard;
  /** Which condition matched, for the verdict's explanation. */
  why: string[];
}

const lower = (s: string) => s.toLowerCase();

/** The guards that match `pr`, in the set's order. Pure and deterministic. */
export function matchGuards(set: GuardSet, pr: GuardSubject): GuardMatch[] {
  const out: GuardMatch[] = [];
  const repoName = lower(pr.repo.slice(pr.repo.indexOf("/") + 1));
  for (const g of set.guards) {
    const why: string[] = [];
    let ok = true;
    if (g.paths !== undefined) {
      const res = g.paths.map((p) => ({ p, re: globToRegExp(p) }));
      const hit = pr.paths.map((path) => ({ path, glob: res.find((r) => r.re.test(path))?.p })).find((x) => x.glob !== undefined);
      if (hit === undefined) ok = false;
      else why.push(`${hit.path} matches ${hit.glob}`);
    }
    if (ok && g.authors !== undefined) {
      if (g.authors.some((a) => lower(a) === lower(pr.author))) why.push(`author ${pr.author}`);
      else ok = false;
    }
    if (ok && g.repos !== undefined) {
      if (g.repos.some((r) => lower(r) === lower(pr.repo) || lower(r) === repoName)) why.push(`repository ${pr.repo}`);
      else ok = false;
    }
    if (!ok) continue;
    if (why.length === 0) why.push(g.invalid !== undefined ? "unreadable guard file" : "no condition: every PR");
    out.push({ guard: g, why });
  }
  return out;
}
