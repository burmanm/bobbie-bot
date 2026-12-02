/**
 * `review-bot console` (R-8 step 3, the exit offline): on a fixture store,
 * every harvested repository and PR has its page, every number of
 * `review-bot report --format json` is on its repository's page, each PR's
 * timeline is browsable, and two builds are byte for byte the same. No
 * network and no token.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { consoleFixture } from "../core/console-testing.ts";
import { esc, type LoopReport, numberLeaves, prPath, repoPath } from "../core/index.ts";
import { DirectoryStore } from "../store/index.ts";
import { runConsoleCommand } from "./console.ts";
import { runReportCommand } from "./report.ts";

const work = realpathSync(mkdtempSync(join(tmpdir(), "review-bot-console-")));
after(() => rmSync(work, { recursive: true, force: true }));

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (s: string) => void out.push(s), stderr: (s: string) => void err.push(s) }, out, err };
}

async function fixtureStore(): Promise<string> {
  const root = join(work, "store");
  const store = new DirectoryStore(root, "main");
  for (const r of consoleFixture().repos) {
    for (const rec of r.records) await store.putRunRecord(rec);
    for (const m of r.metrics) await store.putPrMetrics(m);
    for (const o of r.outcomes) await store.putOutcomes(o);
  }
  return root;
}

function tree(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.isDirectory()) Object.assign(out, tree(join(dir, e.name), `${prefix}${e.name}/`));
    else out[`${prefix}${e.name}`] = readFileSync(join(dir, e.name), "utf8");
  }
  return out;
}

test("the exit offline: every harvested repository and PR has its page, every number of the report is on it, each PR's timeline; two builds are identical; no network", async () => {
  const store = await fixtureStore();
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("the console used the network");
  }) as typeof fetch;
  let a: Record<string, string>;
  let b: Record<string, string>;
  try {
    for (const name of ["a", "b"]) {
      const c = io();
      assert.equal(await runConsoleCommand(["--store", store, "--out", join(work, name)], c.io), 0, c.err.join(""));
      assert.match(c.err.join(""), /2 repositories, 4 PR\(s\), 7 page\(s\)/);
    }
    a = tree(join(work, "a"));
    b = tree(join(work, "b"));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(a, b, "the same store gives the same bytes");

  // The report as `review-bot report --format json` gives it, from the same store.
  const r = io();
  assert.equal(await runReportCommand(["--store", store, "--format", "json"], r.io), 0);
  const report = JSON.parse(r.out.join("")) as LoopReport;
  const data = JSON.parse(a["console.json"]!) as { report: LoopReport; repos: Array<{ repo: string; prs: Array<{ number: number; timeline: Array<{ at: string }> }> }> };
  assert.deepEqual(data.report, report);
  for (const repo of report.repos) {
    const page = a[repoPath(repo.repo)]!;
    for (const [path, v] of numberLeaves(repo)) assert.ok(page.includes(`data-field="${esc(path)}">${esc(String(v))}</td>`), `${repo.repo} ${path}`);
  }
  // Every PR the store has, harvested or with runs only, and its timeline.
  const store2 = new DirectoryStore(store, "main");
  for (const repo of await store2.listRepos()) {
    const numbers = new Set([...(await store2.listPrMetricsPrs(repo)), ...(await store2.listRunRecords(repo)).map((x) => x.run.prNumber)]);
    for (const n of numbers) {
      const page = a[prPath(repo, n)];
      assert.ok(page !== undefined, `${repo} PR ${n}`);
      const pr = data.repos.find((x) => x.repo === repo)!.prs.find((x) => x.number === n)!;
      for (const e of pr.timeline) assert.ok(page.includes(`<li><code>${esc(e.at)}</code>`), `${repo} PR ${n} ${e.at}`);
    }
  }
});

test("usage errors exit 2; a non-empty output directory or an unreadable store exits 1", async () => {
  for (const args of [[], ["--store", "s"], ["--out", "o"], ["--store", "s", "--out", "o", "--repo", "x"], ["--store", "s", "--out", "o", "--name", ".."], ["--store", "s", "--out", "o", "--since", "soon"]]) {
    assert.equal(await runConsoleCommand(args, io().io), 2, args.join(" "));
  }
  const full = join(work, "full");
  mkdirSync(full);
  writeFileSync(join(full, "x"), "");
  const c = io();
  assert.equal(await runConsoleCommand(["--store", join(work, "nope"), "--out", full], c.io), 1);
  assert.match(c.err.join(""), /is not empty/);
  // An empty store: an index that says so.
  const empty = io();
  assert.equal(await runConsoleCommand(["--store", join(work, "empty-store"), "--out", join(work, "empty-out")], empty.io), 0, empty.err.join(""));
  assert.match(readFileSync(join(work, "empty-out", "index.html"), "utf8"), /No repositories in the store/);
});
