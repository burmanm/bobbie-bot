import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { dedupeAgainstOwnThreads, type OwnThread } from "./reconcile.ts";
import { finding } from "./test-fixtures.ts";

const at = (path: string, startLine: number, endLine = startLine) => [{ path, startLine, endLine }];

describe("dedupeAgainstOwnThreads (S-6, I-2 #9)", () => {
  const threads: OwnThread[] = [
    { commentId: "10", path: "a.go", startLine: 3, endLine: 5, tag: "important", state: "answered [wrong]" },
    { commentId: "11", path: "a.go", startLine: 20, endLine: 20, tag: "nit", state: "open" },
    { commentId: "12", path: "b.go", startLine: 7, endLine: 7, state: "resolved" },
  ];

  test("the same tag on overlapping lines of an earlier thread is a duplicate, whatever the thread's state", () => {
    const [a, b, c] = dedupeAgainstOwnThreads(
      [finding({ tag: "important", locations: at("a.go", 5, 6) }), finding({ tag: "nit", locations: at("a.go", 20) }), finding({ tag: "nit", locations: at("b.go", 7) })],
      threads,
    );
    assert.equal(a!.status, "duplicate");
    assert.equal(a!.statusReason, "already raised by this bot in comment 10 at a.go:3-5 (thread answered [wrong])");
    assert.equal(b!.statusReason, "already raised by this bot in comment 11 at a.go:20 (thread open)");
    assert.equal(c!.status, "duplicate", "a thread whose tag could not be read matches any tag");
  });

  test("another tag, other lines, another file, a Pre-existing or a finding already dropped are left as they are", () => {
    const input = [
      finding({ tag: "nit", locations: at("a.go", 4) }),
      finding({ tag: "important", locations: at("a.go", 6) }),
      finding({ tag: "important", locations: at("c.go", 4) }),
      finding({ tag: "pre-existing", locations: at("a.go", 4) }),
      finding({ tag: "important", locations: at("a.go", 4), status: "refuted", statusReason: "x" }),
    ];
    assert.deepEqual(dedupeAgainstOwnThreads(input, threads), input);
  });

  test("only the anchor counts: another instance on a thread's lines does not", () => {
    const f = finding({ tag: "important", locations: [...at("c.go", 1), ...at("a.go", 4)] });
    assert.equal(dedupeAgainstOwnThreads([f], threads)[0]!.status, "proposed");
  });
});
