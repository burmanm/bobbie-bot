/** `review-bot compare` (R-7 step 5, L-7). */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { main } from "./main.ts";
import { runCompareCommand } from "./compare.ts";

const work = realpathSync(mkdtempSync(join(tmpdir(), "compare-cli-")));
after(() => rmSync(work, { recursive: true, force: true }));
function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}
const payload = (comments: Array<[string, number, string]>) => JSON.stringify({ review: { commit_id: "a".repeat(40), event: "COMMENT", body: "", comments: comments.map(([path, line, body]) => ({ path, line, side: "RIGHT", body })) }, thread_replies: [] });

test("a file against a file, and against an eval case directory of runs", async () => {
  const human = join(work, "human.json");
  writeFileSync(human, payload([["a.go", 3, "**Important.** x"]]));
  const bot = join(work, "bot.json");
  writeFileSync(bot, payload([["a.go", 3, "**Important.** y"]]));
  const a = io();
  assert.equal(await runCompareCommand([human, bot, "--format", "json"], a.io), 0, a.err.join(""));
  const d = JSON.parse(a.out.join(""));
  assert.equal(d.kind, "review-diff");
  assert.equal(d.importedComments[0].matchedRuns, 1);

  const dir = join(work, "case-1");
  mkdirSync(dir);
  writeFileSync(join(dir, "run-1.review.json"), payload([["a.go", 3, "**Important.** y"]]));
  writeFileSync(join(dir, "run-2.review.json"), payload([]));
  writeFileSync(join(dir, "run-1.record.json"), "{}");
  const b = io();
  assert.equal(await main(["compare", human, dir], b.io), 0, b.err.join(""));
  assert.match(b.out.join(""), /\| `a\.go:3` \| important \| `x` \| 1 of 2 \| 1 of 2 \|/);
});

test("errors: usage 2, unreadable or wrong shape 1", async () => {
  const bad = io();
  assert.equal(await runCompareCommand(["only-one.json"], bad.io), 2);
  assert.equal(await runCompareCommand(["a", "b", "--tolerance", "-1"], io().io), 2);
  const notJson = join(work, "x.json");
  writeFileSync(notJson, "nope");
  const c = io();
  assert.equal(await runCompareCommand([notJson, notJson], c.io), 1);
  assert.match(c.err.join(""), /x\.json is not JSON/);
  const missing = io();
  assert.equal(await runCompareCommand([join(work, "none.json"), notJson], missing.io), 1);
  const empty = join(work, "empty-dir");
  mkdirSync(empty);
  const human = join(work, "h2.json");
  writeFileSync(human, payload([]));
  const e = io();
  assert.equal(await runCompareCommand([human, empty], e.io), 1);
  assert.match(e.err.join(""), /no run-<n>\.review\.json/);
});
