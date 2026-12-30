/**
 * Knowledge (A-5, D-6, D-7): the repository's `AGENTS.md`, `REVIEW.md` and
 * vendored `.review/*-guidelines.md`, plus bot settings in
 * `.review/review-bot.yaml` — all read from the **base** tree, never the
 * head. Per-area `REVIEW.md` files (A-5) are loaded once the changed paths
 * are known: a `REVIEW.md` in any directory above a changed file applies to
 * it, in addition to the root one (core/review-areas.ts says how they
 * combine).
 *
 * For the pilot, the knowledge files can come from another directory
 * (`--knowledge-dir`, `--guidelines`) while the repository has none of its
 * own; the run record says so.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Value } from "typebox/value";
import {
  candidateAreaDirs,
  isGuidelinesName,
  parseRulesRef,
  RULES_AUTOMERGE,
  RULES_GUARDS,
  RULES_LEVELS,
  RULES_REVIEW_MD,
  RULES_SOURCE_FILE,
  rulesDisplayPath,
  rulesLevelDir,
  type RulesLevel,
  RulesSource,
} from "../core/index.ts";

export interface KnowledgeFile {
  /** Display path: repository-relative for the base tree, otherwise the file name. */
  path: string;
  source: "base" | "override" | "rules";
  /** For a rules file (R-9): its level. */
  level?: RulesLevel;
  /** Absolute path for an override, else undefined. */
  origin?: string;
  text: string;
  sha256: string;
}

export interface Knowledge {
  agents?: KnowledgeFile;
  review?: KnowledgeFile;
  guidelines: KnowledgeFile[];
  /** `.review/review-bot.yaml` text, when present. */
  botConfig?: KnowledgeFile;
  /** `.review/guards.yaml`, the repository's own guards (R-9, R-10), when present. */
  guards?: KnowledgeFile;
  /** `.review/automerge.yaml`, the repository's own auto-merge rules (R-10), when present. */
  automerge?: KnowledgeFile;
  /** Per-area `REVIEW.md` files, path order (A-5). Filled by `loadAreaReviews`. */
  areas: KnowledgeFile[];
  /** The tree the root `REVIEW.md` came from; area files come from the same one. */
  tree?: { root: string; source: "base" | "override" };
  /** Central rules (R-9), when the run was given a rules directory. */
  rules?: Rules;
  /**
   * A second reviewer's focus (R-7 step 3): `.review/reviewer-<name>.md`
   * from the same tree as `REVIEW.md`, for `ai-review/<name>` other than
   * `main`. Filled by `loadReviewerFocus`.
   */
  focus?: KnowledgeFile;
}

/** Central rules (R-9, D-20) as read for one run. */
export interface Rules {
  /** The rules repository and the commit the files were read at (P-5). */
  repo: string;
  sha: string;
  /** `REVIEW.md` of each level that has one, organization first. */
  reviews: KnowledgeFile[];
  /** `<name>-guidelines.md` files, organization first, then by name. */
  guidelines: KnowledgeFile[];
  /** `guards.yaml` of each level that has one (R-10 evaluates them). */
  guards: KnowledgeFile[];
  /** `automerge.yaml` of each level that has one (R-10). */
  automerge: KnowledgeFile[];
}

export interface RulesInput {
  /** A directory holding `org/` and `repos/<name>/`, a clone of the rules repository or the gate's copy. */
  dir: string;
  /** `owner/name@<sha>`; needed when the directory has no `rules.json`, and must agree with it otherwise. */
  ref?: string;
}

export class RulesError extends Error {
  override name = "RulesError";
}

export interface KnowledgeOverride {
  /** Directory holding AGENTS.md, REVIEW.md and optionally .review/. */
  dir?: string;
  /** Extra guideline files. */
  guidelines?: string[];
}

const MAX_KNOWLEDGE_BYTES = 512 * 1024;

/** Read `rel` inside `root`, refusing anything that resolves outside it. */
export function readInside(root: string, rel: string): string | undefined {
  const realRoot = realpathSync(root);
  const target = resolve(realRoot, rel);
  if (!existsSync(target)) return undefined;
  const real = realpathSync(target);
  const r = relative(realRoot, real);
  if (r === "" || r.startsWith("..") || isAbsolute(r)) return undefined;
  const st = statSync(real);
  if (!st.isFile() || st.size > MAX_KNOWLEDGE_BYTES) return undefined;
  return readFileSync(real, "utf8");
}

export function knowledgeFile(path: string, source: KnowledgeFile["source"], text: string, origin?: string): KnowledgeFile {
  const f: KnowledgeFile = { path, source, text, sha256: createHash("sha256").update(text, "utf8").digest("hex") };
  if (origin !== undefined) f.origin = origin;
  return f;
}

const file = knowledgeFile;

function guidelineNames(root: string): string[] {
  const dir = join(root, ".review");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((n) => /^[A-Za-z0-9._-]+-guidelines\.md$/.test(n))
    .sort()
    .map((n) => `.review/${n}`);
}

function fromTree(root: string, source: "base" | "override"): Knowledge {
  const k: Knowledge = { guidelines: [], areas: [], tree: { root, source } };
  const read = (rel: string) => readInside(root, rel);
  const origin = (rel: string) => (source === "override" ? resolve(root, rel) : undefined);
  const agents = read("AGENTS.md");
  if (agents !== undefined) k.agents = file("AGENTS.md", source, agents, origin("AGENTS.md"));
  const review = read("REVIEW.md");
  if (review !== undefined) k.review = file("REVIEW.md", source, review, origin("REVIEW.md"));
  for (const rel of guidelineNames(root)) {
    const text = read(rel);
    if (text !== undefined) k.guidelines.push(file(rel, source, text, origin(rel)));
  }
  const yaml = read(".review/review-bot.yaml");
  if (yaml !== undefined) k.botConfig = file(".review/review-bot.yaml", source, yaml, origin(".review/review-bot.yaml"));
  const guards = read(".review/guards.yaml");
  if (guards !== undefined) k.guards = file(".review/guards.yaml", source, guards, origin(".review/guards.yaml"));
  const automerge = read(".review/automerge.yaml");
  if (automerge !== undefined) k.automerge = file(".review/automerge.yaml", source, automerge, origin(".review/automerge.yaml"));
  return k;
}

export function loadKnowledge(baseTree: string, override: KnowledgeOverride = {}): Knowledge {
  const base = fromTree(baseTree, "base");
  if (override.dir === undefined && (override.guidelines ?? []).length === 0) return base;

  const k: Knowledge = override.dir === undefined ? base : fromTree(override.dir, "override");
  // Bot settings and guards stay the base branch's unless the override directory has its own.
  if (k.botConfig === undefined && base.botConfig !== undefined) k.botConfig = base.botConfig;
  if (k.guards === undefined && base.guards !== undefined) k.guards = base.guards;
  if (k.automerge === undefined && base.automerge !== undefined) k.automerge = base.automerge;
  for (const g of override.guidelines ?? []) {
    const abs = resolve(g);
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_KNOWLEDGE_BYTES) throw new Error(`guidelines file ${g} is not a readable file`);
    k.guidelines.push(file(abs.split("/").pop()!, "override", readFileSync(abs, "utf8"), abs));
  }
  return k;
}

/**
 * Read the central rules for `reviewedRepo` (R-9): `org/` and
 * `repos/<name>/`, only the files `isRulesFileName` allows, each read
 * inside the directory (no symlink out of it). The commit comes from
 * `rules.json` (the gate's fetch) or `input.ref`; with neither the run
 * cannot name it, and is refused. `rules.json` must have been written for
 * this repository.
 */
export function loadRules(input: RulesInput, reviewedRepo: string): Rules {
  const dir = resolve(input.dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new RulesError(`rules directory ${input.dir} does not exist`);
  let repo: string;
  let sha: string;
  const sourceText = readInside(dir, RULES_SOURCE_FILE);
  if (sourceText !== undefined) {
    let source: unknown;
    try {
      source = JSON.parse(sourceText);
    } catch {
      throw new RulesError(`${RULES_SOURCE_FILE} in the rules directory is not JSON`);
    }
    if (!Value.Check(RulesSource, source)) throw new RulesError(`${RULES_SOURCE_FILE} in the rules directory is invalid`);
    if (source.for !== reviewedRepo) throw new RulesError(`the rules were fetched for ${source.for}, not ${reviewedRepo}`);
    ({ repo, sha } = source);
    if (input.ref !== undefined) {
      const r = parseRulesRef(input.ref);
      if (r.repo !== repo || r.sha !== sha) throw new RulesError(`--rules-ref ${input.ref} disagrees with ${RULES_SOURCE_FILE} (${repo}@${sha})`);
    }
  } else {
    if (input.ref === undefined) throw new RulesError(`the rules directory has no ${RULES_SOURCE_FILE}; name its commit with --rules-ref owner/name@<sha>, so the run record can (P-5)`);
    try {
      ({ repo, sha } = parseRulesRef(input.ref));
    } catch (e) {
      throw new RulesError((e as Error).message);
    }
  }
  const rules: Rules = { repo, sha, reviews: [], guidelines: [], guards: [], automerge: [] };
  for (const level of RULES_LEVELS) {
    const levelDir = rulesLevelDir(level, reviewedRepo);
    const at = (name: string): KnowledgeFile | undefined => {
      const text = readInside(dir, `${levelDir}/${name}`);
      if (text === undefined) return undefined;
      const f = file(rulesDisplayPath(levelDir, name), "rules", text, join(dir, levelDir, name));
      f.level = level;
      return f;
    };
    const review = at(RULES_REVIEW_MD);
    if (review !== undefined) rules.reviews.push(review);
    const guards = at(RULES_GUARDS);
    if (guards !== undefined) rules.guards.push(guards);
    const automerge = at(RULES_AUTOMERGE);
    if (automerge !== undefined) rules.automerge.push(automerge);
    const abs = join(dir, levelDir);
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      for (const name of readdirSync(abs).filter(isGuidelinesName).sort()) {
        const g = at(name);
        if (g !== undefined) rules.guidelines.push(g);
      }
    }
  }
  return rules;
}

/** Whether the repository has a `REVIEW.md` of its own or a central one for it (A-5, R-9; Q-66). */
export function isOnboarded(k: Knowledge): boolean {
  return k.review !== undefined || (k.rules?.reviews.some((f) => f.level === "repo") ?? false);
}

/** At most this many area files are loaded; more is a sign of a misconfigured repository. */
export const MAX_AREA_FILES = 50;

/**
 * Load the area `REVIEW.md` files that apply to `paths` (A-5): one in any
 * directory above a changed file, from the same tree as the root file.
 * Sets and returns `k.areas`.
 */
export function loadAreaReviews(k: Knowledge, paths: readonly string[]): KnowledgeFile[] {
  k.areas = [];
  if (k.tree === undefined || k.review === undefined) return k.areas;
  const { root, source } = k.tree;
  for (const dir of candidateAreaDirs(paths)) {
    if (k.areas.length >= MAX_AREA_FILES) break;
    const rel = `${dir}/REVIEW.md`;
    const text = readInside(root, rel);
    if (text !== undefined) k.areas.push(file(rel, source, text, source === "override" ? resolve(root, rel) : undefined));
  }
  return k.areas;
}

/** The reviewer the default `REVIEW.md` alone configures; any other name needs a focus file (R-7 step 3). */
export const MAIN_REVIEWER = "main";

/** `.review/reviewer-<name>.md`: what a second reviewer, `ai-review/<name>`, looks for (R-7 step 3). */
export function reviewerFocusPath(name: string): string {
  return `.review/reviewer-${name}.md`;
}

/**
 * The focus of reviewer `name` (R-7 step 3), read like `REVIEW.md`: from
 * the base tree, or the override directory when one gave `REVIEW.md`.
 * Nothing for `main`, whose focus is `REVIEW.md` itself.
 */
export function loadReviewerFocus(k: Knowledge, name: string): KnowledgeFile | undefined {
  delete k.focus;
  if (name === MAIN_REVIEWER || k.tree === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return undefined;
  const { root, source } = k.tree;
  const rel = reviewerFocusPath(name);
  const text = readInside(root, rel);
  if (text === undefined) return undefined;
  k.focus = file(rel, source, text, source === "override" ? resolve(root, rel) : undefined);
  return k.focus;
}

/** The files the run loaded, for the run record (A-6). */
export function knowledgeFileList(k: Knowledge): string[] {
  const rules = k.rules === undefined ? [] : [...k.rules.reviews, ...k.rules.guidelines, ...k.rules.guards, ...k.rules.automerge];
  const all = [...rules, k.agents, k.review, k.focus, ...k.areas, ...k.guidelines, k.botConfig, k.guards, k.automerge].filter((f): f is KnowledgeFile => f !== undefined);
  return all.map((f) =>
    f.source === "base" ? `base:${f.path}` : f.source === "rules" ? `${f.path}#sha256=${f.sha256.slice(0, 12)}` : `override:${f.origin}#sha256=${f.sha256.slice(0, 12)}`,
  );
}

/** Knowledge paths a PR edit would have changed; a PR cannot reconfigure the bot (C-3). */
export function isKnowledgePath(path: string): boolean {
  return path === "AGENTS.md" || path === "REVIEW.md" || path.endsWith("/REVIEW.md") || /^\.review\/[^/]+$/.test(path);
}
