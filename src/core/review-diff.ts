/**
 * Import and diff of independently produced reviews (L-7, R-7 step 5). A
 * review written elsewhere (a person, a stronger model in an interactive
 * session) in GitHub's review payload shape is compared mechanically with
 * the bot's: the dry-run output, a live run's output, or the eval's
 * captured `run-<n>.review.json`. Pure; no judging (E-0): a match is a
 * candidate, the same place in the code, not the same verdict.
 *
 * As built:
 *
 * - **Shapes**: the bot's output and the review-process dry runs
 *   (`{review: {commit_id, event, body, comments}, thread_replies}`), or a
 *   bare review payload (`{commit_id, body, comments}`). Inline comments
 *   are what is compared; the summary body and thread replies are not.
 * - **A comment's place** is its path and lines (`start_line`..`line`).
 *   Its tag is the first word, `Important`, `Nit` or `Pre-existing`
 *   (I-2 #3), and its title the rest of the first line.
 * - **Match**: same path, lines overlapping, or within `tolerance` lines
 *   (default 0, like the eval's hit, Q-28). Each comment matches at most
 *   one on the other side; a candidate with the same tag is taken first,
 *   then the nearest.
 * - Against several runs of one replay (a directory of
 *   `run-<n>.review.json`), each imported comment says in how many runs a
 *   bot comment matched it, and each bot comment that no imported one
 *   matched is listed once per fingerprint-free place (path and lines).
 * - Text from either review is shown only as inert code (H-51).
 */
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { markdownTable, untrustedCell } from "./report.ts";
import { RUN_RECORD_TOOL } from "./run-record.ts";

export const REVIEW_DIFF_SCHEMA_VERSION = 1;
const MAX_COMMENTS = 2000;
const MAX_TITLE = 200;

const PayloadComment = Type.Object({
  path: Type.String({ minLength: 1, maxLength: 4096 }),
  line: Type.Integer({ minimum: 1 }),
  start_line: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
  body: Type.String({ maxLength: 262_144 }),
});
const ReviewPayloadShape = Type.Object({
  commit_id: Type.Optional(Type.String({ maxLength: 64 })),
  body: Type.Optional(Type.String()),
  comments: Type.Array(PayloadComment, { maxItems: MAX_COMMENTS }),
});

export const REVIEW_TAGS = ["important", "nit", "pre-existing"] as const;
export type ReviewTag = (typeof REVIEW_TAGS)[number] | "untagged";

export interface ReviewComment {
  path: string;
  startLine: number;
  endLine: number;
  tag: ReviewTag;
  title: string;
}

export interface ImportedReview {
  commitId?: string;
  comments: ReviewComment[];
}

export class ReviewImportError extends Error {
  override name = "ReviewImportError";
}

/** "**Important.** Title" → tag and title. */
export function commentHead(body: string): { tag: ReviewTag; title: string } {
  const first = (body.split(/\r?\n/).find((l) => l.trim() !== "") ?? "").replace(/[*_`]/g, "").trim();
  const m = /^(important|nit|pre-existing)\b\s*[.:]?\s*(.*)$/i.exec(first);
  if (m === null) return { tag: "untagged", title: first.slice(0, MAX_TITLE) };
  return { tag: m[1]!.toLowerCase() as ReviewTag, title: m[2]!.trim().slice(0, MAX_TITLE) };
}

/** Parse either payload shape; throws ReviewImportError naming what is wrong. */
export function parseReviewPayload(data: unknown, label: string): ImportedReview {
  const obj = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : undefined;
  // The bot's output without a review (skipped, failed, or nothing to post): no comments.
  if (obj !== undefined && !("review" in obj) && !("comments" in obj) && ("dry_run" in obj || "thread_replies" in obj)) return { comments: [] };
  const inner = obj !== undefined && "review" in obj ? obj.review : data;
  if (inner === undefined || inner === null) return { comments: [] };
  if (!Value.Check(ReviewPayloadShape, inner)) {
    const e = [...Value.Errors(ReviewPayloadShape, inner)].slice(0, 3).map((x) => `${x.instancePath || "/"}: ${x.message}`);
    throw new ReviewImportError(`${label} is not a GitHub review payload: ${e.join("; ")}`);
  }
  return {
    ...(inner.commit_id === undefined ? {} : { commitId: inner.commit_id }),
    comments: inner.comments.map((c) => {
      const start = typeof c.start_line === "number" ? Math.min(c.start_line, c.line) : c.line;
      return { path: c.path, startLine: start, endLine: c.line, ...commentHead(c.body) };
    }),
  };
}

const gap = (a: ReviewComment, b: ReviewComment): number => (a.endLine < b.startLine ? b.startLine - a.endLine : b.endLine < a.startLine ? a.startLine - b.endLine : 0);

/** Pairs of indexes (a, b), each comment in at most one pair. */
export function matchComments(a: readonly ReviewComment[], b: readonly ReviewComment[], tolerance = 0): Array<[number, number]> {
  const used = new Set<number>();
  const pairs: Array<[number, number]> = [];
  a.forEach((x, i) => {
    let best: number | undefined;
    for (const [j, y] of b.entries()) {
      if (used.has(j) || y.path !== x.path || gap(x, y) > tolerance) continue;
      if (best === undefined) best = j;
      else {
        const cur = b[best]!;
        const better = (y.tag === x.tag ? 0 : 1) - (cur.tag === x.tag ? 0 : 1) || gap(x, y) - gap(x, cur);
        if (better < 0) best = j;
      }
    }
    if (best !== undefined) {
      used.add(best);
      pairs.push([i, best]);
    }
  });
  return pairs;
}

const Place = Type.Object({ path: Type.String(), startLine: Type.Integer(), endLine: Type.Integer() }, { additionalProperties: false });
const Item = Type.Object({ ...Place.properties, tag: Type.String(), title: Type.String() }, { additionalProperties: false });

export const ReviewDiff = Type.Object(
  {
    tool: Type.Literal(RUN_RECORD_TOOL),
    toolVersion: Type.String(),
    kind: Type.Literal("review-diff"),
    schemaVersion: Type.Literal(REVIEW_DIFF_SCHEMA_VERSION),
    imported: Type.Object({ name: Type.String(), commitId: Type.Optional(Type.String()), comments: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
    bot: Type.Object(
      { name: Type.String(), runs: Type.Integer({ minimum: 1 }), commitIds: Type.Array(Type.String()), comments: Type.Integer({ minimum: 0 }) },
      { additionalProperties: false },
    ),
    tolerance: Type.Integer({ minimum: 0 }),
    /** Every imported comment, with the runs in which a bot comment matched it and the tag that matched. */
    importedComments: Type.Array(
      Type.Object({ ...Item.properties, matchedRuns: Type.Integer({ minimum: 0 }), sameTagRuns: Type.Integer({ minimum: 0 }) }, { additionalProperties: false }),
    ),
    /** Bot comments no imported comment matched, by place, with the runs that posted one there. */
    botOnly: Type.Array(Type.Object({ ...Item.properties, runs: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })),
  },
  { additionalProperties: false },
);
export type ReviewDiff = Static<typeof ReviewDiff>;

/** The imported review against one or more of the bot's (one per replay run). */
export function diffReviews(o: {
  imported: ImportedReview;
  importedName: string;
  bot: readonly ImportedReview[];
  botName: string;
  tolerance?: number;
  toolVersion: string;
}): ReviewDiff {
  if (o.bot.length === 0) throw new ReviewImportError("no bot review to compare with");
  const tolerance = o.tolerance ?? 0;
  const matched = o.imported.comments.map(() => ({ runs: 0, same: 0 }));
  const botOnly = new Map<string, { item: ReviewComment; runs: number }>();
  for (const run of o.bot) {
    const pairs = matchComments(o.imported.comments, run.comments, tolerance);
    const hit = new Set(pairs.map(([, j]) => j));
    for (const [i, j] of pairs) {
      matched[i]!.runs++;
      if (run.comments[j]!.tag === o.imported.comments[i]!.tag) matched[i]!.same++;
    }
    const seen = new Set<string>();
    run.comments.forEach((c, j) => {
      if (hit.has(j)) return;
      const key = JSON.stringify([c.path, c.startLine, c.endLine, c.tag]);
      if (seen.has(key)) return;
      seen.add(key);
      const prev = botOnly.get(key);
      if (prev === undefined) botOnly.set(key, { item: c, runs: 1 });
      else prev.runs++;
    });
  }
  const byPlace = (x: ReviewComment, y: ReviewComment) => (x.path < y.path ? -1 : x.path > y.path ? 1 : x.startLine - y.startLine || x.endLine - y.endLine);
  return {
    tool: RUN_RECORD_TOOL,
    toolVersion: o.toolVersion,
    kind: "review-diff",
    schemaVersion: REVIEW_DIFF_SCHEMA_VERSION,
    imported: { name: o.importedName, ...(o.imported.commitId === undefined ? {} : { commitId: o.imported.commitId }), comments: o.imported.comments.length },
    bot: {
      name: o.botName,
      runs: o.bot.length,
      commitIds: [...new Set(o.bot.map((r) => r.commitId).filter((c): c is string => c !== undefined))].sort(),
      comments: o.bot.reduce((n, r) => n + r.comments.length, 0),
    },
    tolerance,
    importedComments: o.imported.comments.map((c, i) => ({ ...c, matchedRuns: matched[i]!.runs, sameTagRuns: matched[i]!.same })),
    botOnly: [...botOnly.values()].sort((x, y) => byPlace(x.item, y.item)).map(({ item, runs }) => ({ ...item, runs })),
  };
}

const where = (c: { path: string; startLine: number; endLine: number }) => untrustedCell(c.startLine === c.endLine ? `${c.path}:${c.startLine}` : `${c.path}:${c.startLine}-${c.endLine}`);

/** Inert Markdown (H-51). */
export function renderReviewDiffMarkdown(d: ReviewDiff): string {
  const runs = d.bot.runs;
  const out: string[] = [
    `# Review diff: ${untrustedCell(d.imported.name)} against ${untrustedCell(d.bot.name)}`,
    "",
    `${d.imported.comments} imported inline comment(s); ${d.bot.comments} from the bot over ${runs} run(s). A match is the same file with overlapping lines${d.tolerance > 0 ? ` (or within ${d.tolerance} lines)` : ""}: a candidate, not a verdict (E-0). Summaries and replies are not compared.`,
    "",
  ];
  const commits = new Set([...(d.imported.commitId === undefined ? [] : [d.imported.commitId]), ...d.bot.commitIds]);
  if (commits.size > 1) out.push(`The reviews are of different commits (${[...commits].map((c) => untrustedCell(c.slice(0, 12))).join(", ")}): lines may have moved between them.`, "");
  const missed = d.importedComments.filter((c) => c.matchedRuns === 0);
  out.push("## Imported comments the bot did not make", "");
  out.push(...(missed.length === 0 ? ["None.", ""] : markdownTable(["Where", "Tag", "Title"], missed.map((c) => [where(c), c.tag, untrustedCell(c.title)]))));
  out.push("## Imported comments the bot also made", "");
  const hit = d.importedComments.filter((c) => c.matchedRuns > 0);
  out.push(
    ...(hit.length === 0
      ? ["None.", ""]
      : markdownTable(
          ["Where", "Tag", "Title", "Matched in runs", "Same tag in runs"],
          hit.map((c) => [where(c), c.tag, untrustedCell(c.title), `${c.matchedRuns} of ${runs}`, `${c.sameTagRuns} of ${runs}`]),
        )),
  );
  out.push("## Bot comments the imported review did not make", "");
  out.push(
    ...(d.botOnly.length === 0
      ? ["None.", ""]
      : markdownTable(["Where", "Tag", "Title", "Runs"], d.botOnly.map((c) => [where(c), c.tag, untrustedCell(c.title), `${c.runs} of ${runs}`]))),
  );
  return `${out.join("\n").trimEnd()}\n`;
}
