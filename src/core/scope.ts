/**
 * Review scope (S-1): whether the diff of the commits since the last
 * reviewed head can stand for "what the author changed since then". It
 * cannot when the base branch was merged into the PR in between: the
 * compare of the two heads then carries the base's own changes, which are
 * not part of the PR, and an incremental review would review them (S-1:
 * "full (first run or base changed)"). Pure.
 *
 * The test needs no merge base and no platform call, only the two diffs the
 * run already has: every change since the last review must also be a change
 * of the pull request. A file the PR's diff does not touch, or a line the
 * commits since add that the PR's diff does not add, came from somewhere
 * else. A revert to the base's content (a file the author added and then
 * deleted, a line put back as it was) looks the same and also gives a full
 * review; that costs one round, not a missed change. Lines the base removes
 * from a file the PR also changes are not seen: removed lines have no head
 * position to compare.
 */
import type { FilePatch, LineRange } from "./diff.ts";

/** At most this many paths are named in the reason. */
const NAMED = 3;

export interface ForeignChanges {
  /** Paths changed since the last review that are not the PR's changes. */
  paths: string[];
  /** One line for the log, the record and the summary. */
  reason: string;
}

function covered(r: LineRange, by: readonly LineRange[]): boolean {
  // Ranges from one file's hunks are disjoint and sorted; walk the needed lines.
  let next = r.start;
  for (const b of [...by].sort((x, y) => x.start - y.start)) {
    if (b.end < next) continue;
    if (b.start > next) return false;
    next = b.end + 1;
    if (next > r.end) return true;
  }
  return next > r.end;
}

/**
 * Changes in `since` (the diff of the commits since the last reviewed head)
 * that the PR's own diff `full` does not have, or undefined when every one
 * is the PR's. `sinceSha` only names the commit in the reason.
 */
export function foreignChanges(full: readonly FilePatch[], since: readonly FilePatch[], sinceSha: string): ForeignChanges | undefined {
  const byPath = new Map<string, FilePatch>();
  for (const f of full) {
    if (f.newPath !== undefined) byPath.set(f.newPath, f);
    if (f.oldPath !== undefined && !byPath.has(f.oldPath)) byPath.set(f.oldPath, f);
  }
  const paths: string[] = [];
  for (const s of since) {
    const own = (s.newPath !== undefined ? byPath.get(s.newPath) : undefined) ?? (s.oldPath !== undefined ? byPath.get(s.oldPath) : undefined);
    if (own === undefined) {
      paths.push(s.path);
      continue;
    }
    if (s.binary || own.binary || s.newPath === undefined || own.newPath !== s.newPath) continue;
    const added = own.hunks.flatMap((h) => h.added);
    if (s.hunks.some((h) => h.added.some((r) => !covered(r, added)))) paths.push(s.path);
  }
  if (paths.length === 0) return undefined;
  const named = paths.slice(0, NAMED).map((p) => `\`${p.replace(/[`\r\n]/g, "_")}\``).join(", ");
  const more = paths.length > NAMED ? ` and ${paths.length - NAMED} more` : "";
  return {
    paths,
    reason: `the commits since \`${sinceSha.slice(0, 7)}\` change ${named}${more} beyond the pull request's own diff (the base branch was merged in, or a change was reverted), so the whole pull request is reviewed again`,
  };
}
