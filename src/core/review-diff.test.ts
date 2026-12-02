import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Value } from "typebox/value";
import { assertInert, assertNoCommandLines } from "./markdown-testing.ts";
import { commentHead, diffReviews, matchComments, parseReviewPayload, renderReviewDiffMarkdown, ReviewDiff, ReviewImportError } from "./review-diff.ts";

const c = (path: string, line: number, body: string, start?: number) => ({ path, line, body, ...(start === undefined ? {} : { start_line: start }) });

describe("import and diff of independent reviews (L-7, R-7 step 5)", () => {
  test("both shapes parse: the bot's output and a bare payload; a run without a review has no comments", () => {
    const wrapped = parseReviewPayload({ dry_run: true, review: { commit_id: "abc", event: "COMMENT", body: "x", comments: [c("a.go", 5, "**Important.** Nil map.", 3)] }, thread_replies: [] }, "bot");
    assert.deepEqual(wrapped, { commitId: "abc", comments: [{ path: "a.go", startLine: 3, endLine: 5, tag: "important", title: "Nil map." }] });
    const bare = parseReviewPayload({ comments: [c("b.go", 1, "Nit: rename")] }, "x");
    assert.deepEqual(bare.comments[0], { path: "b.go", startLine: 1, endLine: 1, tag: "nit", title: "rename" });
    assert.deepEqual(parseReviewPayload({ dry_run: true, thread_replies: [] }, "x"), { comments: [] });
    assert.throws(() => parseReviewPayload({ comments: [{ path: "a", body: "x" }] }, "mine.json"), (e: unknown) => e instanceof ReviewImportError && /mine\.json is not a GitHub review payload/.test(e.message));
  });

  test("comment heads: the tag is the first word, markup dropped; anything else is untagged", () => {
    assert.deepEqual(commentHead("**Pre-existing.** Old bug\nmore"), { tag: "pre-existing", title: "Old bug" });
    assert.deepEqual(commentHead("\n\nLooks off"), { tag: "untagged", title: "Looks off" });
  });

  test("matching: same file, overlapping lines (or within the tolerance), one-to-one, same tag first", () => {
    const a = parseReviewPayload({ comments: [c("a.go", 10, "Important: x"), c("a.go", 30, "Nit: y")] }, "a").comments;
    const b = parseReviewPayload({ comments: [c("a.go", 11, "Nit: near", 9), c("a.go", 10, "Important: same"), c("a.go", 33, "Nit: z")] }, "b").comments;
    assert.deepEqual(matchComments(a, b), [[0, 1]], "the same-tag candidate wins; 30 vs 33 is no match without tolerance");
    assert.deepEqual(matchComments(a, b, 3), [
      [0, 1],
      [1, 2],
    ]);
  });

  test("against several runs: k of N per imported comment, bot-only places counted once per run; the report is inert", () => {
    const imported = parseReviewPayload({ commit_id: "1111111", comments: [c("a.go", 10, "**Important.** Race on `m` [link](https://evil.example)"), c("b.go", 2, "Nit: name")] }, "human.json");
    const run1 = parseReviewPayload({ review: { commit_id: "2222222", comments: [c("a.go", 10, "**Important.** Data race"), c("z.go", 1, "**Nit.** <img src=x>")] } }, "r1");
    const run2 = parseReviewPayload({ review: { commit_id: "2222222", comments: [c("a.go", 10, "**Nit.** races"), c("z.go", 1, "**Nit.** <img src=x>")] } }, "r2");
    const d = diffReviews({ imported, importedName: "human.json", bot: [run1, run2], botName: "case-1 (2 runs)", toolVersion: "0" });
    assert.deepEqual([...Value.Errors(ReviewDiff, d)].map((e) => e.message), []);
    assert.deepEqual(
      d.importedComments.map((x) => [x.path, x.matchedRuns, x.sameTagRuns]),
      [
        ["a.go", 2, 1],
        ["b.go", 0, 0],
      ],
    );
    assert.deepEqual(d.botOnly.map((x) => [x.path, x.runs]), [["z.go", 2]]);
    const md = renderReviewDiffMarkdown(d);
    assertNoCommandLines(md);
    assertInert(md.split("\n").filter((l) => !/^\| ---(?: \| ---)* \|$/.test(l)).join("\n"));
    assert.match(md, /different commits/);
    assert.match(md, /## Imported comments the bot did not make\n\n\| Where \| Tag \| Title \|\n\| --- \| --- \| --- \|\n\| `b\.go:2` \| nit \| `name` \|/);
    assert.match(md, /\| `a\.go:10` \| important \| `Race on m \[link\]\(https:\/\/evil\.example\)` \| 2 of 2 \| 1 of 2 \|/);
    assert.throws(() => diffReviews({ imported, importedName: "x", bot: [], botName: "y", toolVersion: "0" }), ReviewImportError);
  });
});
