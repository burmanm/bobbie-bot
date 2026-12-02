/**
 * The generated check (R-6 step 4; L-5 steps 1, 3, 4): the safe pattern
 * subset, the in-process run, and the generated shell scripts run for real
 * on their own fixtures (sh, find and grep only).
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { Value } from "typebox/value";
import { applyReviewMdEdit, CheckProposal, checkScript, checkSpec, type CheckSpec, LearnChecks, runCheck, unsafePattern } from "../core/index.ts";
import { requireExplicitBareRepository } from "../core/git-env.ts";
import { DirectoryStore } from "../store/index.ts";
import { runLearnCommand } from "../cli/learn.ts";
import { fillCheckStore, makeCheckRepo, REVIEW_MD } from "./checks-testing.ts";
import { scopedFiles } from "./check-build.ts";

const work = realpathSync(mkdtempSync(join(tmpdir(), "learn-check-")));
const saved = { ...process.env };
requireExplicitBareRepository(process.env);
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(work, { recursive: true, force: true });
});
let n = 0;

test("the safe pattern subset: what grep -E, ripgrep and JavaScript read alike", () => {
  for (const ok of ["\\.items\\[[a-z]+\\] =", "^func [A-Z]", "(foo|bar)baz?", "a{2,3}", "x\\$y", "panic\\(\"", "`raw`", "a\\+?", "[+?]+", "x+ ?y", "(a?)?"]) assert.equal(unsafePattern(ok), undefined, ok);
  for (const [bad, why] of [
    ["\\d+", /only escaped punctuation/],
    ["[\\[]", /inside \[\.\.\.\]/],
    ["[[:alpha:]]", /POSIX classes/],
    ["[]a]", /first in/],
    ["it's", /not in the safe subset/],
    ["a\tb", /not in the safe subset/],
    ["(a", /not a valid pattern/],
    ["[a-z", /unclosed/],
    ["", /1 to 200/],
    // Lazy in ripgrep and JavaScript, (X+)? in grep -E: a?? matches every line there.
    ["a+?b", /quantifier after a quantifier/],
    ["a*?", /quantifier after a quantifier/],
    ["a??", /quantifier after a quantifier/],
    ["a{2,3}?", /quantifier after a quantifier/],
    ["(ab)+?", /quantifier after a quantifier/],
  ] as const) {
    assert.match(unsafePattern(bad)!, why, bad);
  }
  assert.deepEqual(checkSpec({ pattern: "a.b", literal: true, path: "./pkg/", glob: "**/*.go" }), { pattern: "a\\.b", dir: "pkg", name: "*.go", ignoreCase: false });
  assert.match((checkSpec({ pattern: "x", path: "../etc" }) as { refused: string }).refused, /plain directory/);
  assert.match((checkSpec({ pattern: "x", path: ".review/checks" }) as { refused: string }).refused, /plain directory/);
  assert.match((checkSpec({ pattern: "x", glob: "{a,b}.go" }) as { refused: string }).refused, /plain file-name/);
});

test("in-process and in sh: the same hits, the same file count; .review/ never scanned; a quote cannot leave the pattern", () => {
  const spec: CheckSpec = { pattern: "\\.items\\[[a-z]+\\] =", dir: ".", name: "*.go", ignoreCase: false };
  const files = new Map([
    ["pkg/a.go", "x\ns.items[k] = v\n"],
    ["pkg/b.go", "nothing\n"],
    ["pkg/c.txt", "s.items[k] = v\n"],
    [".review/checks/x/must-flag/pkg/a.go", "s.items[k] = v\n"],
    ["dir with space/d.go", "m.items[j] = 1\n"],
  ]);
  const run = runCheck(spec, files);
  assert.deepEqual(run, { checked: 3, hits: [{ path: "dir with space/d.go", line: 1, text: "m.items[j] = 1" }, { path: "pkg/a.go", line: 2, text: "s.items[k] = v" }] });
  const root = join(work, `sh${n++}`);
  for (const [p, t] of files) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
  const script = join(work, "check.sh");
  writeFileSync(script, checkScript("0123456789ab", spec, "test"));
  const r = spawnSync("sh", [script, root], { encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n").map((l) => l.replace(/^\.\//, "")).sort(), ["dir with space/d.go:1:m.items[j] = 1", "pkg/a.go:2:s.items[k] = v"]);
  assert.match(r.stderr, /found \(checked 3 file\(s\)\)/);
  rmSync(join(root, "pkg", "a.go"));
  rmSync(join(root, "dir with space"), { recursive: true });
  const clean = spawnSync("sh", [script, root], { encoding: "utf8" });
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /checked 1 file\(s\), nothing found/);
  assert.throws(() => checkScript("0123456789ab", { ...spec, pattern: "a'; touch /tmp/x; '" }, "x"), /unsafe/);
});

test("a whole-tree check skips .git (and any nested .git) and binary files, in sh as in-process", () => {
  const spec: CheckSpec = { pattern: "items\\[", dir: ".", ignoreCase: false };
  const root = join(work, `git${n++}`);
  const files: Record<string, string> = {
    "a.go": "s.items[k] = v\n",
    ".git/objects/pack/x.txt": "items[\n",
    ".git/HEAD": "items[ in a ref\n",
    "vendor/mod/.git/config": "items[\n",
    "bin.dat": "items[\u0000binary\n",
  };
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), t);
  }
  const inProcess = runCheck(spec, scopedFiles(root, spec));
  assert.deepEqual(inProcess, { checked: 2, hits: [{ path: "a.go", line: 1, text: "s.items[k] = v" }] }, "a.go and bin.dat are looked at");
  const script = join(work, `check-git-${n}.sh`);
  writeFileSync(script, checkScript("0123456789ab", spec, "test"));
  const r = spawnSync("sh", [script, root], { encoding: "utf8" });
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n").map((l) => l.replace(/^\.\//, "")), ["a.go:1:s.items[k] = v"]);
  assert.match(r.stderr, /checked 2 file\(s\)/);
});

async function build(o: { source?: string; dirOf?: (pkg: string) => string } = {}) {
  const dir = join(work, `t${n++}`);
  const repo = makeCheckRepo(dir, o.dirOf === undefined ? {} : { dirOf: o.dirOf });
  const store = new DirectoryStore(join(dir, "store"), "main");
  await fillCheckStore(store, repo, o.source === undefined ? {} : { source: o.source });
  const out: string[] = [];
  const err: string[] = [];
  const code = await runLearnCommand(
    ["checks", "--store", join(dir, "store"), "--repo", "o/r", "--repo-dir", repo.repoDir, "--work", join(dir, "w"), "--replay", "--build", "--format", "json"],
    { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t) },
    { env: {} },
  );
  assert.equal(code, 0, err.join(""));
  const report = JSON.parse(out.join("")) as LearnChecks;
  assert.ok(Value.Check(LearnChecks, report));
  return { dir, repo, store, report, checks: await store.listCheckProposals("o/r") };
}

test("a held detector becomes a check proposal: fixtures, test, default-branch hits, the cited REVIEW.md line; its own test passes in sh", async () => {
  const { dir, checks, report } = await build();
  assert.equal(checks.length, 1);
  const p = checks[0]!;
  assert.ok(Value.Check(CheckProposal, p));
  assert.equal(p.status, "ready", p.detail);
  assert.deepEqual(p.spec, { pattern: "\\.items\\[[a-z]+\\] =", dir: "pkg", name: "*.go", ignoreCase: false });
  assert.deepEqual(p.results.mustFlag.map((r) => [r.prNumber, r.hits]), [[1, 1], [2, 1], [3, 1]]);
  assert.deepEqual(p.results.mustNotFlag.map((r) => [r.prNumber, r.hits]), [[1, 0], [2, 0], [3, 0]]);
  // pkg/d/d.go on the default branch was never flagged: a probable false positive. internal/ is out of scope.
  assert.deepEqual(p.results.defaultBranch.hits.map((h) => h.path), ["pkg/d/d.go"]);
  assert.equal(p.results.defaultBranch.checked, 4);
  assert.deepEqual(p.reviewMd.delete, { op: "delete", section: "focus on", line: "Writes to a map that may be nil." });
  assert.ok(applyReviewMdEdit(REVIEW_MD, p.reviewMd.delete!).ok);
  assert.deepEqual(p.files.map((f) => f.path).sort(), [
    `.review/checks/${p.id}/check.sh`,
    `.review/checks/${p.id}/must-flag/pkg/a/a.go`,
    `.review/checks/${p.id}/must-flag/pkg/b/b.go`,
    `.review/checks/${p.id}/must-flag/pkg/c/c.go`,
    `.review/checks/${p.id}/must-not-flag/pkg/a/a.go`,
    `.review/checks/${p.id}/must-not-flag/pkg/b/b.go`,
    `.review/checks/${p.id}/must-not-flag/pkg/c/c.go`,
    `.review/checks/${p.id}/test.sh`,
  ]);
  assert.deepEqual(report.repos[0]!.candidates[0]!.checks, [{ id: p.id, status: "ready", defaultBranchHits: 1, deletesLine: true }]);
  // The generated test, run as the repository's CI would.
  const repoCopy = join(dir, "pr-tree");
  for (const f of p.files) {
    mkdirSync(dirname(join(repoCopy, f.path)), { recursive: true });
    writeFileSync(join(repoCopy, f.path), f.text);
  }
  for (const f of p.files.filter((x) => x.path.endsWith(".sh"))) chmodSync(join(repoCopy, f.path), 0o755);
  const t = spawnSync("sh", [join(repoCopy, `.review/checks/${p.id}/test.sh`)], { encoding: "utf8" });
  assert.equal(t.status, 0, `${t.stdout}${t.stderr}`);
  assert.match(t.stdout, /ok: the check flags must-flag\/ and passes must-not-flag\//);
  // And on the default branch it reports the unflagged instance, without scanning its own fixtures.
  const main = join(dir, "main");
  mkdirSync(main);
  execFileSync("sh", ["-c", `git --git-dir "$0/.git" archive HEAD | tar -x -C "$1"`, join(dir, "repo"), main]);
  for (const f of p.files) {
    mkdirSync(dirname(join(main, f.path)), { recursive: true });
    writeFileSync(join(main, f.path), f.text);
  }
  const onMain = spawnSync("sh", [join(main, `.review/checks/${p.id}/check.sh`), main], { encoding: "utf8" });
  assert.equal(onMain.status, 1);
  assert.equal(onMain.stdout.trim().replace(/^\.\//, ""), "pkg/d/d.go:3:func f(m *M) { m.items[k] = 1 }");
});

test("refused: a detector with a pattern outside the safe subset; nothing is built from one that does not hold", async () => {
  const unsafe = await build({ source: `return await tools.grep({ pattern: "\\\\w+\\\\.items\\\\[", path: "pkg" });` });
  assert.equal(unsafe.checks[0]!.status, "refused");
  assert.match(unsafe.checks[0]!.detail!, /not in the safe subset/);
  assert.deepEqual(unsafe.checks[0]!.files, []);
  const misses = await build({ source: `return await tools.grep({ pattern: "nothing like this", path: "pkg" });` });
  assert.deepEqual(misses.checks, []);
  assert.deepEqual(misses.report.repos[0]!.candidates[0]!.checks, []);
});

test("refused: a fixture whose path a learn PR could not write, with the reason", async () => {
  // (A path with a space never gets here: pi's grep hit on it is not read as one, so the detector does not hold.)
  const bracketed = await build({ dirOf: (pkg) => (pkg === "b" ? "[id]" : pkg) });
  assert.equal(bracketed.report.repos[0]!.candidates[0]!.holds![0]!.holds, true, bracketed.report.repos[0]!.candidates[0]!.holds![0]!.reason);
  assert.equal(bracketed.checks[0]!.status, "refused");
  assert.match(bracketed.checks[0]!.detail!, /fixture path "pkg\/\[id\]\/b\.go" cannot be written by a learn PR: only letters/);
  assert.deepEqual(bracketed.checks[0]!.files, []);
});
