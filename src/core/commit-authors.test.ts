/** Whose commits a PR holds, for a `withoutReview` rule's `authors` (Q-101). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type CommitFact, commitProblems } from "./commit-authors.ts";

const BOT = "dependabot[bot]";
const good: CommitFact = { sha: "a".repeat(40), author: BOT, committer: "web-flow", verified: true };
const other = "b".repeat(40);

test("commits: all by a listed account, committed by GitHub or a listed one, signed, all read, up to the head", () => {
  assert.deepEqual(commitProblems([BOT], good.sha, [good], 1), []);
  assert.deepEqual(commitProblems([BOT], good.sha, [{ ...good, sha: other }, { ...good, committer: BOT }], 2), []);
  const bad: Array<[CommitFact[], number, RegExp]> = [
    [[], 0, /could not be read/],
    [[good], 251, /only 1 of 251/],
    [[{ ...good, sha: other }], 1, /do not include the PR's head/],
    [[good, { ...good, sha: other, author: "mallory", committer: "mallory" }], 2, /commit bbbbbbb is by mallory/],
    [[{ ...good, author: undefined }], 1, /unknown author/],
    // The author field is whatever the commit's maker typed; the signature and the committer are not.
    [[{ ...good, verified: false }], 1, /no signature GitHub verified/],
    [[{ ...good, committer: "mallory" }], 1, /committed by mallory/],
    [[{ ...good, committer: undefined }], 1, /committed by an unknown account/],
  ];
  for (const [commits, total, re] of bad) assert.match(commitProblems([BOT], good.sha, commits, total).join("; "), re);
});

test("a listed person may add a commit of their own to the bot's branch; case does not matter", () => {
  const fixup = { ...good, sha: other, author: "Alice", committer: "alice" };
  assert.deepEqual(commitProblems([BOT, "alice"], other, [good, fixup], 2), []);
  assert.match(commitProblems([BOT, "alice"], other, [good, { ...fixup, verified: false }], 2).join(), /no signature/);
});
