/**
 * Trees of a reviewed repository at given commits, for R-6's fixtures and
 * replays: each commit extracted once into its own directory from a
 * snapshot source (a local clone through `git archive`, or GitHub through
 * `gh`, read-only). The files are PR content: read as data with
 * `readInside` (no path outside the tree, symlinks resolved, size capped),
 * never executed here.
 */
import { execFile } from "node:child_process";
import { mkdirSync, existsSync } from "node:fs";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { type CheckFixture, MAX_FLAGGED_LINES } from "../core/index.ts";
import { readInside } from "../pipeline/knowledge.ts";
import type { SnapshotSource } from "../platform/index.ts";

export class TreeCache {
  readonly dir: string;
  private readonly source: SnapshotSource;
  private readonly done = new Map<string, Promise<string>>();

  constructor(source: SnapshotSource, dir: string) {
    this.source = source;
    this.dir = resolve(dir);
  }

  /** The tree of `sha`, extracted on first use. */
  tree(sha: string): Promise<string> {
    if (!/^[0-9a-f]{40}$/.test(sha)) return Promise.reject(new Error(`not a commit SHA: ${JSON.stringify(sha)}`));
    let p = this.done.get(sha);
    if (p === undefined) {
      const dest = join(this.dir, sha);
      p = (async () => {
        if (!existsSync(dest)) {
          mkdirSync(dest, { recursive: true });
          await this.source.extract("head", sha, dest);
        }
        return dest;
      })();
      this.done.set(sha, p);
    }
    return p;
  }

  /** A file of a tree as text; undefined when it is not there (or not a readable file inside it). */
  async file(sha: string, path: string): Promise<string | undefined> {
    return readInside(await this.tree(sha), path);
  }
}

/** Fill each case's flagged lines and whether the fixed file exists. A tree that cannot be read marks the case. */
export async function readFixtures(fixtures: readonly CheckFixture[], trees: TreeCache): Promise<CheckFixture[]> {
  const out: CheckFixture[] = [];
  for (const f of fixtures) {
    const fx: CheckFixture = { ...f, flagged: { ...f.flagged }, ...(f.fixed === undefined ? {} : { fixed: { ...f.fixed } }) };
    if (/^[0-9a-f]{40}$/.test(f.flagged.sha)) {
      try {
        {
          const text = await trees.file(f.flagged.sha, f.path);
          fx.flagged.lines = text === undefined ? [] : text.replace(/\r\n?/g, "\n").split("\n").slice(f.startLine - 1, Math.min(f.endLine, f.startLine - 1 + MAX_FLAGGED_LINES));
          if (text === undefined) fx.missing = `${f.path} is not in the flagged head`;
        }
        if (fx.fixed !== undefined) fx.fixed.exists = (await trees.file(fx.fixed.sha, f.path)) !== undefined;
      } catch (e) {
        fx.missing = `cannot read the trees: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`;
      }
    }
    out.push(fx);
  }
  return out;
}

/** The commit a ref names in a local clone (`HEAD`: its default branch). The clone is named with --git-dir (C-3a). */
export async function resolveCommit(repoDir: string, ref = "HEAD"): Promise<string> {
  if (!/^[A-Za-z0-9._/-]+$/.test(ref) || ref.startsWith("-") || ref.includes("..")) throw new Error(`not a plain ref: ${JSON.stringify(ref)}`);
  const gitDir = existsSync(join(repoDir, ".git")) ? join(repoDir, ".git") : repoDir;
  const { stdout } = await promisify(execFile)("git", ["--git-dir", gitDir, "rev-parse", "--verify", `${ref}^{commit}`], { encoding: "utf8" });
  const sha = stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`${ref} is not a commit in ${repoDir}`);
  return sha;
}
