/** `review-bot report` (R-3 step 4): from the store alone, deterministic, validated like harvest. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "typebox/value";
import { LoopReport } from "../core/index.ts";
import { prMetricsRecord, prOutcomesRecord } from "../core/test-fixtures.ts";
import { DirectoryStore } from "../store/index.ts";
import { main } from "./main.ts";
import { runReportCommand } from "./report.ts";

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t) }, out, err };
}

async function withStore(body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "report-cli-"));
  try {
    const store = new DirectoryStore(root, "main");
    for (const repo of ["o/r", "other/s"]) {
      await store.putPrMetrics(
        prMetricsRecord({
          repo,
          prNumber: 4,
          rounds: 2,
          cost: { usd: 0.25, usdCompleteStepsOnly: 0.25, stepsWithIncompleteUsage: 0, complete: true, billed: true },
          timings: { endedAt: "2026-11-18T10:00:00Z", totalMs: 7_200_000, authorTurnaroundMs: [], backToAuthor: 0 },
        }),
      );
      await store.putOutcomes(prOutcomesRecord({ repo, prNumber: 4, published: 2, fixed: 1, wrong: 1 }));
    }
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("usage errors exit 2 before the store is read", async () => {
  for (const args of [
    [],
    ["--store", ""],
    ["--store", "s", "--repo", "x"],
    ["--store", "s", "--repo", "o/../x"],
    ["--store", "s", "--name", "../x"],
    ["--store", "s", "--since", "yesterday"],
    ["--store", "s", "--since", "2026-13-45"],
    ["--store", "s", "--format", "html"],
    ["--store", "s", "positional"],
    ["--store", "s", "--token", "x"],
  ]) {
    const c = io();
    assert.equal(await runReportCommand(args, c.io), 2, args.join(" "));
    assert.match(c.err.join(""), /review-bot report --store/);
    assert.deepEqual(c.out, []);
  }
});

test("every repository in the store by default; JSON is the schema; rebuilding gives the same bytes", async () => {
  await withStore(async (root) => {
    const a = io();
    assert.equal(await runReportCommand(["--store", root, "--format", "json"], a.io), 0, a.err.join(""));
    const report = JSON.parse(a.out.join("")) as unknown;
    assert.ok(Value.Check(LoopReport, report));
    const r = report as LoopReport;
    assert.deepEqual(r.repos.map((x) => [x.repo, x.weeks.map((w) => w.week), x.all.shares.fixed]), [
      ["o/r", ["2026-W47"], 0.5],
      ["other/s", ["2026-W47"], 0.5],
    ]);
    const b = io();
    assert.equal(await runReportCommand(["--store", root, "--format", "json"], b.io), 0);
    assert.equal(b.out.join(""), a.out.join(""));
  });
});

test("Markdown for the chosen repositories; --since leaves earlier weeks out; a bad record exits 1", async () => {
  await withStore(async (root) => {
    const c = io();
    assert.equal(await runReportCommand(["--store", root, "--repo", "other/s"], c.io), 0, c.err.join(""));
    const md = c.out.join("");
    assert.match(md, /^# review-bot report: `ai-review\/main`/);
    assert.match(md, /## `other\/s`/);
    assert.doesNotMatch(md, /## `o\/r`/);
    assert.match(md, /\| 2026-W47 \| 1 \| 0 \| 2 \/ 2 \| 0\.250 USD \|/);

    const later = io();
    assert.equal(await runReportCommand(["--store", root, "--repo", "o/r", "--since", "2026-11-23"], later.io), 0);
    assert.match(later.out.join(""), /weeks from 2026-11-23/);
    assert.match(later.out.join(""), /No PR ended in the period\./);

    const other = io();
    assert.equal(await runReportCommand(["--store", root, "--name", "security"], other.io), 0);
    assert.match(other.out.join(""), /No repositories in the store for this reviewer\./);

    await writeFile(join(root, "o", "r", "main", "metrics", "pr-5.json"), "{not json");
    const bad = io();
    assert.equal(await runReportCommand(["--store", root], bad.io), 1);
    assert.match(bad.err.join(""), /pr-5\.json/);
    assert.deepEqual(bad.out, []);
  });
});

test("main dispatches report and lists it in the usage", async () => {
  const c = io();
  assert.equal(await main(["report", "--bogus"], c.io), 2);
  assert.match(c.err.join(""), /review-bot report --store/);
  const h = io();
  await main(["--help"], h.io);
  assert.match(h.out.join(""), /review-bot report --store/);
});
