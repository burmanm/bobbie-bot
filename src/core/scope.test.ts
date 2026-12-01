import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseDiff } from "./diff.ts";
import { foreignChanges } from "./scope.ts";

const SINCE = "fedcba9876543210fedcba9876543210fedcba98";

/** A modification of `path`: `hunks` as [newStart, lines] where lines start with " ", "+" or "-". */
function modified(path: string, ...hunks: Array<[number, string[]]>): string {
  const body = hunks.map(([start, lines]) => {
    const oldCount = lines.filter((l) => !l.startsWith("+")).length;
    const newCount = lines.filter((l) => !l.startsWith("-")).length;
    return [`@@ -${start},${oldCount} +${start},${newCount} @@`, ...lines].join("\n");
  });
  return [`diff --git a/${path} b/${path}`, "index 1111111..2222222 100644", `--- a/${path}`, `+++ b/${path}`, ...body].join("\n") + "\n";
}

function added(path: string, lines: string[]): string {
  return (
    [
      `diff --git a/${path} b/${path}`,
      "new file mode 100644",
      "index 0000000..3333333",
      "--- /dev/null",
      `+++ b/${path}`,
      `@@ -0,0 +1,${lines.length} @@`,
      ...lines.map((l) => `+${l}`),
    ].join("\n") + "\n"
  );
}

// The PR adds lines 10-12 of a.go and the whole of new.go.
const FULL = parseDiff(modified("a.go", [9, [" ctx", "+one", "+two", "+three", " ctx"]]) + added("new.go", ["x", "y"]));

describe("foreignChanges (S-1 scope)", () => {
  test("the author's own commits since the last review are incremental", () => {
    // Since the last review the author added line 11 and rewrote new.go's second line.
    const since = parseDiff(modified("a.go", [10, [" one", "+two", " three"]]) + modified("new.go", [1, [" x", "-old", "+y"]]));
    assert.equal(foreignChanges(FULL, since, SINCE), undefined);
  });

  test("a file the PR does not change, or a line the PR does not add, means the base was merged in", () => {
    const since = parseDiff(modified("a.go", [40, [" ctx", "+from base", " ctx"]]) + modified("b.go", [1, ["+other", " ctx"]]));
    const f = foreignChanges(FULL, since, SINCE);
    assert.deepEqual(f?.paths, ["a.go", "b.go"]);
    assert.match(f!.reason, /^the commits since `fedcba9` change `a\.go`, `b\.go` beyond the pull request's own diff \(the base branch was merged in/);
  });

  test("names at most three paths; backticks in a path cannot end the code span", () => {
    const since = parseDiff(["b.go", "c.go", "d.go", "e`x.go"].map((p) => added(p, ["z"])).join(""));
    const f = foreignChanges(FULL, since, SINCE)!;
    assert.equal(f.paths.length, 4);
    assert.match(f.reason, /change `b\.go`, `c\.go`, `d\.go` and 1 more beyond/);
    assert.ok(!foreignChanges(FULL, parseDiff(added("e`x.go", ["z"])), SINCE)!.reason.includes("e`x"));
  });

  test("a revert to the base's content also gives a full review", () => {
    // The PR once added gone.go; it is deleted since, so the PR's diff no longer has it.
    const since = parseDiff(
      ["diff --git a/gone.go b/gone.go", "deleted file mode 100644", "index 4444444..0000000", "--- a/gone.go", "+++ /dev/null", "@@ -1,1 +0,0 @@", "-z"].join("\n") + "\n",
    );
    assert.deepEqual(foreignChanges(FULL, since, SINCE)?.paths, ["gone.go"]);
  });

  test("deletions only in a file the PR changes are not seen (no head line to compare)", () => {
    const since = parseDiff(modified("a.go", [30, [" ctx", "-removed by base", " ctx"]]));
    assert.equal(foreignChanges(FULL, since, SINCE), undefined);
  });

  test("an added range must be covered as a whole, also across adjacent hunks of the PR", () => {
    const full = parseDiff(modified("a.go", [1, ["+1", "+2", " c"]], [4, [" c", "+5", "+6"]]));
    assert.equal(foreignChanges(full, parseDiff(modified("a.go", [1, ["+1", "+2"]])), SINCE), undefined);
    assert.deepEqual(foreignChanges(full, parseDiff(modified("a.go", [1, ["+1", "+2", "+3"]])), SINCE)?.paths, ["a.go"]);
  });
});
