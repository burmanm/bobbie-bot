/**
 * Central rules read from a directory (R-9): only the two level directories,
 * only the allowed names, never through a symlink out of the directory.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { isOnboarded, loadRules, RulesError } from "./knowledge.ts";

const work = realpathSync(mkdtempSync(join(tmpdir(), "review-bot-rules-")));
after(() => rmSync(work, { recursive: true, force: true }));
const SHA = "a".repeat(40);

test("loadRules: symlinks out of the directory are not read; names outside the allowed set are ignored", () => {
  const dir = join(work, "r1");
  mkdirSync(join(dir, "org"), { recursive: true });
  mkdirSync(join(dir, "repos", "widget"), { recursive: true });
  writeFileSync(join(work, "secret.md"), "OUTSIDE\n");
  symlinkSync(join(work, "secret.md"), join(dir, "org", "REVIEW.md"));
  symlinkSync(join(work, "secret.md"), join(dir, "org", "x-guidelines.md"));
  writeFileSync(join(dir, "repos", "widget", "REVIEW.md"), "# widget\n");
  writeFileSync(join(dir, "repos", "widget", "AGENTS.md"), "not read\n");
  writeFileSync(join(dir, "repos", "widget", "guards.yaml"), "guards: []\n");
  const r = loadRules({ dir, ref: `example/rules@${SHA}` }, "example/widget");
  assert.deepEqual(
    r.reviews.map((f) => f.path),
    ["rules:repos/widget/REVIEW.md"],
  );
  assert.deepEqual(r.guidelines, []);
  assert.deepEqual(
    r.guards.map((f) => [f.path, f.level]),
    [["rules:repos/widget/guards.yaml", "repo"]],
  );
  assert.equal(isOnboarded({ guidelines: [], areas: [], rules: r }), true);
});

test("loadRules: a bad ref or a missing directory is a RulesError", () => {
  assert.throws(() => loadRules({ dir: join(work, "missing"), ref: `example/rules@${SHA}` }, "example/widget"), RulesError);
  mkdirSync(join(work, "r2"));
  assert.throws(() => loadRules({ dir: join(work, "r2"), ref: "example/rules@main" }, "example/widget"), RulesError);
  writeFileSync(join(work, "r2", "rules.json"), "{not json");
  assert.throws(() => loadRules({ dir: join(work, "r2") }, "example/widget"), /not JSON/);
  writeFileSync(join(work, "r2", "rules.json"), JSON.stringify({ kind: "review-bot-rules", repo: "example/rules", sha: "main", for: "example/widget", files: [] }));
  assert.throws(() => loadRules({ dir: join(work, "r2") }, "example/widget"), /invalid/);
});
