/** R-10 step 3: a revert of the PR, as the harvest reads it from the timeline. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { revertOf, type TimelineNodeJson } from "./github-source.ts";

const node = (over: Partial<NonNullable<TimelineNodeJson["source"]>> = {}): TimelineNodeJson => ({
  __typename: "CrossReferencedEvent",
  createdAt: "2026-11-21T09:00:00Z",
  source: { __typename: "PullRequest", number: 9, title: 'Revert "docs: fix typo"', body: "Reverts o/r#7\n\nBroke the build.", merged: true, mergedAt: "2026-11-21T10:00:00Z", repository: { nameWithOwner: "o/r" }, ...over },
});

test("GitHub's revert of this PR, merged, in the same repository, is a revert at its merge time", () => {
  assert.deepEqual(revertOf(node(), "o/r", 7), { kind: "reverted", at: "2026-11-21T10:00:00Z", by: 9 });
  assert.deepEqual(revertOf(node(), "O/R", 7), { kind: "reverted", at: "2026-11-21T10:00:00Z", by: 9 });
});

test("not a revert: unmerged, another PR's revert, another repository, an issue, a mention, a title that only says revert", () => {
  for (const n of [
    node({ merged: false, mergedAt: null }),
    node({ body: "Reverts o/r#70" }),
    node({ body: "Reverts o/other#7" }),
    node({ repository: { nameWithOwner: "x/r" } }),
    node({ __typename: "Issue" }),
    node({ title: "docs: mention of #7" }),
    node({ title: "Revert docs", body: "Reverts o/r#7" }),
    { __typename: "CrossReferencedEvent", createdAt: "2026-11-21T09:00:00Z", source: null },
  ]) {
    assert.equal(revertOf(n, "o/r", 7), undefined, JSON.stringify(n.source));
  }
});
