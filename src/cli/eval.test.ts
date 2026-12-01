/** `review-bot eval` (R-3 step 5, E-4): argument checks, the files it writes, and the same output twice. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import { Value } from "typebox/value";
import { EvalReport } from "../core/index.ts";
import { assertInert } from "../core/markdown-testing.ts";
import { runEvalCommand } from "./eval.ts";
import { main } from "./main.ts";

const CORPUS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "eval", "fixtures", "corpus");
const CORPUS = join(CORPUS_DIR, "corpus.json");
const VARIANTS = join(CORPUS_DIR, "variants.json");
const work = realpathSync(mkdtempSync(join(tmpdir(), "review-bot-eval-cli-")));
after(() => rmSync(work, { recursive: true, force: true }));

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

const deps = () => {
  let t = 0;
  return { now: () => new Date("2026-12-01T12:00:00.000Z"), clock: () => (t += 250) };
};

let outs = 0;
const newOut = () => join(work, `out-${++outs}`);
const base = (out: string) => ["--corpus", CORPUS, "--variants", VARIANTS, "--out", out, "--runs-dir", join(work, "runs"), "--quiet"];

async function usage(args: string[], message: RegExp, code = 2): Promise<void> {
  const c = io();
  assert.equal(await runEvalCommand(args, c.io), code, `${args.join(" ")}: ${c.err.join("")}`);
  assert.match(c.err.join(""), message);
  assert.deepEqual(c.out, []);
}

test("usage errors exit 2 and run nothing", async () => {
  await usage([], /--corpus is required; --variants is required; --out is required/);
  await usage(["--bogus"], /Unknown option/);
  await usage([...base(newOut()), "--runs", "0"], /--runs must be a whole number from 1 to 20/);
  await usage([...base(newOut()), "--runs", "2.5"], /--runs must be/);
  await usage([...base(newOut()), "--runs", "21"], /--runs must be/);
  await usage([...base(newOut()), "--split", "train"], /--split must be tune or held-out/);
  await usage([...base(newOut()), "--case", "../x"], /invalid --case/);
  await usage([...base(newOut()), "--name", "a b"], /invalid --name/);
  await usage([...base(newOut()), "--repo-dir", "nope"], /--repo-dir must be <owner\/name>=<dir>/);
  await usage([...base(newOut()), "--baseline", "nope"], /--baseline "nope" is not a variant .*\(baseline, candidate\)/);
  const full = newOut();
  mkdirSync(full);
  writeFileSync(join(full, "keep.txt"), "mine");
  await usage(base(full), /--out .* is not empty/);
  assert.equal(readFileSync(join(full, "keep.txt"), "utf8"), "mine", "nothing is overwritten");
});

test("a corpus or variants file that cannot be used exits 1", async () => {
  const bad = join(work, "bad.json");
  writeFileSync(bad, JSON.stringify({ schemaVersion: 1, name: "x", cases: [{ id: "a", kind: "known-bad", source: { fixture: "nowhere" } }] }));
  await usage(["--corpus", bad, "--variants", VARIANTS, "--out", newOut()], /corpus: .*known-bad case needs at least one expected issue/, 1);
  writeFileSync(bad, JSON.stringify({ schemaVersion: 1, name: "x", cases: [{ id: "a", kind: "known-clean", source: { fixture: "nowhere" } }] }));
  await usage(["--corpus", bad, "--variants", VARIANTS, "--out", newOut()], /fixture nowhere needs pr\.json, pr\.diff, head, base/, 1);
  await usage(["--corpus", join(work, "missing.json"), "--variants", VARIANTS, "--out", newOut()], /corpus: cannot read/, 1);
  await usage([...base(newOut()), "--case", "no-such-case"], /no case no-such-case in corpus fixture-corpus/, 1);
  await usage([...base(newOut()), "--split", "tune", "--case", "cache-ttl"], /no case of corpus fixture-corpus is selected/, 1);
  const variants = join(work, "variants.json");
  writeFileSync(variants, JSON.stringify({ variants: [{ name: "x" }] }));
  await usage(["--corpus", CORPUS, "--variants", variants, "--out", newOut()], /P-4: no default model/, 1);
});

test("help, and the command is reachable from main", async () => {
  const c = io();
  assert.equal(await main(["eval", "--help"], c.io), 0);
  assert.match(c.out.join(""), /review-bot eval --corpus <manifest\.json> --variants <variants\.json> --out <dir>/);
  const u = io();
  assert.equal(await main(["--help"], u.io), 0);
  assert.match(u.out.join(""), /review-bot eval --corpus/);
});

function files(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.set(relative(dir, p), readFileSync(p, "utf8"));
    }
  };
  walk(dir);
  return out;
}

test("an eval writes the report and every captured review; twice gives the same files", async () => {
  const a = newOut();
  const b = newOut();
  const ca = io();
  const cb = io();
  assert.equal(await runEvalCommand([...base(a), "--runs", "1"], ca.io, deps()), 0, ca.err.join(""));
  assert.equal(await runEvalCommand([...base(b), "--runs", "1"], cb.io, deps()), 0, cb.err.join(""));

  const report = JSON.parse(readFileSync(join(a, "eval.json"), "utf8"));
  assert.ok(Value.Check(EvalReport, report), [...Value.Errors(EvalReport, report)].map((e) => `${e.instancePath}: ${e.message}`).join("\n"));
  assert.equal(report.kind, "eval");
  assert.equal(report.baseline, "baseline");
  assert.equal(report.runsPerCase, 1);
  const md = readFileSync(join(a, "eval.md"), "utf8");
  assert.equal(ca.out.join(""), md, "the Markdown also goes to stdout");
  assertInert(md.split("\n").filter((l) => !/^\| ---(?: \| ---)* \|$/.test(l)).join("\n"));
  assert.match(md, /### No longer hit\n\n- `store-reset`, issue `put-nil-map` \(important\): hit in 1 of 1 runs before, 0 of 1 now/);
  assert.match(md, /### Newly hit\n\n- `cache-ttl`, issue `expiry-inverted` \(important\): hit in 0 of 1 runs before, 1 of 1 now/);

  const fa = files(a);
  const fb = files(b);
  const reviews = [...fa.keys()].filter((k) => k.endsWith(".review.json")).sort();
  assert.equal(reviews.length, 6);
  // Run records carry the steps' measured wall times; everything else is the same byte for byte.
  for (const [name, text] of fa) if (!name.endsWith(".record.json")) assert.equal(fb.get(name), text, name);
  assert.deepEqual([...fb.keys()].sort(), [...fa.keys()].sort());
});

test("--baseline, --split and --case pick the comparison and the cases", async () => {
  const out = newOut();
  const c = io();
  assert.equal(await runEvalCommand([...base(out), "--runs", "1", "--baseline", "candidate", "--split", "held-out", "--case", "cache-ttl", "--case", "store-reset"], c.io, deps()), 0, c.err.join(""));
  const report = JSON.parse(readFileSync(join(out, "eval.json"), "utf8"));
  assert.equal(report.baseline, "candidate");
  assert.equal(report.corpus.split, "held-out");
  assert.deepEqual(report.variants[0].cases.map((x: { id: string }) => x.id), ["store-reset", "cache-ttl"]);
  assert.deepEqual(report.diffs.map((d: { candidate: string }) => d.candidate), ["baseline"]);
  assert.deepEqual(report.diffs[0].noLongerHit.map((i: { issueId: string }) => i.issueId), ["expiry-inverted"]);
});
