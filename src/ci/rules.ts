/**
 * Fetching central rules for the action (R-9, C-3, C-5, D-20): the rules
 * repository's `org/` and `repos/<name>/` files the review reads, from its
 * **default branch head** or a pinned commit. The rules repository changes
 * only through merged PRs (D-20), so its default branch is what maintainers
 * merged (D-19); a PR to the reviewed repository cannot reach it, and a PR
 * to the rules repository itself is not read either: no PR ref is ever
 * asked for.
 *
 * Through the GitHub API, so no job checks anything out. Only the names the
 * review reads (core/rules.ts), directly in the two level directories, as
 * regular files; such a name as a symlink or submodule is an error. Bounded
 * in files and bytes. `rules.json` names the repository, the commit and the
 * reviewed repository the files are for, and is written last.
 */
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRulesFileName, RULES_LEVELS, RULES_SOURCE_FILE, rulesLevelDir, type RulesSource } from "../core/index.ts";
import type { Github } from "./github.ts";

export const RULES_MAX_FILES = 50;
export const RULES_MAX_BYTES = 2 * 1024 * 1024;
/** The review reads no knowledge file larger than this (pipeline/knowledge.ts). */
export const RULES_MAX_FILE_BYTES = 512 * 1024;

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

export interface FetchedRules {
  source: RulesSource;
  bytes: number;
}

/**
 * Copy the rules for `forRepo` from the repository `gh` names, at `ref` or
 * at its default branch's head, into the empty or absent directory `dest`.
 * A rules repository with no files for this repository gives an empty copy
 * that still names the commit.
 */
export async function fetchRules(gh: Github, o: { forRepo: string; ref?: string; dest: string }): Promise<FetchedRules> {
  if (!REPO.test(o.forRepo)) throw new Error(`not owner/name: ${JSON.stringify(o.forRepo)}`);
  if (o.ref !== undefined && !/^[0-9a-f]{40}$/.test(o.ref)) throw new Error("the rules repository must be pinned to a 40-hex commit SHA");
  let sha = o.ref;
  let branch: string | undefined;
  if (sha === undefined) ({ branch, sha } = await gh.getDefaultBranchHead());

  const where = `${gh.repo}@${sha.slice(0, 12)}`;
  const levels = RULES_LEVELS.map((l) => `${rulesLevelDir(l, o.forRepo)}/`);
  const entries = (await gh.getTree(sha)).filter((e) => {
    const level = levels.find((l) => e.path.startsWith(l));
    if (level === undefined) return false;
    const rest = e.path.slice(level.length);
    return !rest.includes("/") && isRulesFileName(rest);
  });
  const files = entries.filter((e) => e.type === "blob" && (e.mode === "100644" || e.mode === "100755"));
  const other = entries.filter((e) => !files.includes(e));
  if (other.length > 0) throw new Error(`${where}: rules files must be regular files, not ${other.map((e) => `${e.path} (${e.mode})`).slice(0, 5).join(", ")}`);
  if (files.length > RULES_MAX_FILES) throw new Error(`${where}: more than ${RULES_MAX_FILES} rules files`);
  const large = files.find((e) => (e.size ?? 0) > RULES_MAX_FILE_BYTES);
  if (large !== undefined) throw new Error(`${where}: ${large.path} is larger than ${RULES_MAX_FILE_BYTES} bytes`);
  if (files.reduce((n, e) => n + (e.size ?? 0), 0) > RULES_MAX_BYTES) throw new Error(`${where}: more than ${RULES_MAX_BYTES} bytes of rules`);

  mkdirSync(o.dest, { recursive: true });
  if (readdirSync(o.dest).length > 0) throw new Error(`${o.dest} is not empty`);
  let bytes = 0;
  const written: string[] = [];
  for (const e of files.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const data = await gh.getBlob(e.sha);
    if (data.length > RULES_MAX_FILE_BYTES) throw new Error(`${where}: ${e.path} is larger than ${RULES_MAX_FILE_BYTES} bytes`);
    bytes += data.length;
    if (bytes > RULES_MAX_BYTES) throw new Error(`${where}: more than ${RULES_MAX_BYTES} bytes of rules`);
    const target = join(o.dest, e.path);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, data, { mode: 0o444, flag: "wx" });
    written.push(e.path);
  }
  const source: RulesSource = { kind: "review-bot-rules", repo: gh.repo, sha, ...(branch === undefined ? {} : { branch }), for: o.forRepo, files: written };
  writeFileSync(join(o.dest, RULES_SOURCE_FILE), `${JSON.stringify(source, null, 2)}\n`, { mode: 0o444, flag: "wx" });
  return { source, bytes };
}
