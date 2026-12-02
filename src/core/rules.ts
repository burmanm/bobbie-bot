/**
 * Central rules (R-9, D-20, A-5): the layout of an organization's rules
 * repository and how its files are named. Pure.
 *
 * A rules repository holds two levels of knowledge:
 *
 * - `org/` — for every repository of the organization;
 * - `repos/<name>/` — for one repository, `<name>` being its name without
 *   the owner (one rules repository per organization).
 *
 * In each level directory the bot reads `REVIEW.md` (the same headings as a
 * repository's own), `<name>-guidelines.md` files and, for R-10,
 * `guards.yaml` and `automerge.yaml`. Nothing else, and nothing in subdirectories (Q-64).
 *
 * Precedence (R-9): review guidance goes to the reviewer most specific
 * last: organization, then central per-repository, then the repository's
 * own `REVIEW.md`, which wins on conflict. The mechanically parsed sections
 * combine as area files do (core/review-areas.ts): skip paths are a union
 * and the strictest nit cap holds (Q-65). Guards work the other way: a
 * guard at any level holds (core/guards.ts).
 *
 * The rules are read at a commit the run record names (P-5): the gate's
 * fetch writes `rules.json` next to the two levels; a local directory is
 * named with `--rules-ref owner/name@<sha>`.
 */
import { Type, type Static } from "typebox";

export const RULES_LEVELS = ["org", "repo"] as const;
export type RulesLevel = (typeof RULES_LEVELS)[number];

/** Written by `review-bot fetch-rules` next to `org/` and `repos/`; read by the review. */
export const RULES_SOURCE_FILE = "rules.json";

const REPO_PATTERN = "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$";
const SHA_PATTERN = "^[0-9a-f]{40}$";
const REPO_RE = new RegExp(REPO_PATTERN);
const SHA_RE = new RegExp(SHA_PATTERN);

export const RulesSource = Type.Object(
  {
    kind: Type.Literal("review-bot-rules"),
    /** The rules repository, owner/name. */
    repo: Type.String({ pattern: REPO_PATTERN }),
    /** The commit the files were read at. */
    sha: Type.String({ pattern: SHA_PATTERN }),
    /** The default branch, when no commit was pinned. */
    branch: Type.Optional(Type.String({ maxLength: 255 })),
    /** The reviewed repository the files were fetched for: `repos/<its name>/`. */
    for: Type.String({ pattern: REPO_PATTERN }),
    /** The files written, rules-relative. */
    files: Type.Array(Type.String({ maxLength: 400 }), { maxItems: 200 }),
  },
  { additionalProperties: false },
);
export type RulesSource = Static<typeof RulesSource>;

/** A rules commit as `owner/name@<40-hex sha>`. */
export function parseRulesRef(ref: string): { repo: string; sha: string } {
  const at = ref.lastIndexOf("@");
  const repo = ref.slice(0, at);
  const sha = ref.slice(at + 1);
  if (at <= 0 || !REPO_RE.test(repo) || !SHA_RE.test(sha)) throw new Error(`a rules ref is owner/name@<40-hex commit SHA>: ${JSON.stringify(ref)}`);
  return { repo, sha };
}

/** The level directory in the rules repository: `org` or `repos/<name>`. */
export function rulesLevelDir(level: RulesLevel, reviewedRepo: string): string {
  if (level === "org") return "org";
  if (!REPO_RE.test(reviewedRepo)) throw new Error(`not owner/name: ${JSON.stringify(reviewedRepo)}`);
  const name = reviewedRepo.slice(reviewedRepo.indexOf("/") + 1);
  if (name === "." || name === "..") throw new Error(`invalid repository name: ${JSON.stringify(name)}`);
  return `repos/${name}`;
}

export const RULES_REVIEW_MD = "REVIEW.md";
export const RULES_GUARDS = "guards.yaml";
/** Auto-merge rules (R-10, core/automerge.ts). */
export const RULES_AUTOMERGE = "automerge.yaml";
const GUIDELINES_RE = /^[A-Za-z0-9._-]+-guidelines\.md$/;

/** A file name the bot reads in a level directory (Q-64). */
export function isRulesFileName(name: string): boolean {
  return name === RULES_REVIEW_MD || name === RULES_GUARDS || name === RULES_AUTOMERGE || GUIDELINES_RE.test(name);
}

export function isGuidelinesName(name: string): boolean {
  return GUIDELINES_RE.test(name);
}

/** How a rules file is named in context.md, skip reasons and the run record. */
export function rulesDisplayPath(levelDir: string, name: string): string {
  return `rules:${levelDir}/${name}`;
}

export function isRulesDisplayPath(path: string): boolean {
  return path.startsWith("rules:");
}

/**
 * On a PR to the rules repository itself, its level directories are
 * knowledge the PR edits (C-3): the review used the default branch's.
 */
export function isRulesTreePath(path: string): boolean {
  return path.startsWith("org/") || path.startsWith("repos/");
}
