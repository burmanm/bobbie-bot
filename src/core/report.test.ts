/** The Loop A report (R-3 step 4): known shares, medians and p90 on a fixture store; deterministic; inert (H-51). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { assertInert, assertNoCommandLines } from "./markdown-testing.ts";
import type { PrMetrics } from "./pr-metrics.ts";
import { buildReport, isoWeek, LoopReport, renderReportMarkdown, stat, type ReportInput } from "./report.ts";
import { prMetricsRecord, prOutcomesRecord } from "./test-fixtures.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);

function pr(n: number, endedAt: string | undefined, over: Partial<PrMetrics> & { usd?: number; total?: number; turnaround?: number[] } = {}): PrMetrics {
  const { usd, total, turnaround, ...rest } = over;
  return prMetricsRecord({
    prNumber: n,
    cost: { usd: usd ?? 0, usdCompleteStepsOnly: usd ?? 0, stepsWithIncompleteUsage: 0, complete: true, billed: true },
    timings: {
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(total !== undefined ? { totalMs: total } : {}),
      authorTurnaroundMs: turnaround ?? [],
      backToAuthor: 0,
    },
    ...rest,
  });
}
const findings = (important: number, nit: number, preExisting: number) => ({ findings: { important, nit, preExisting }, replies: 0 });
const missed = (paths: Array<[string, boolean]>) => ({
  count: paths.length,
  droppedNearby: paths.filter(([, d]) => d).length,
  locations: paths.map(([path, droppedNearby], i) => ({ path, startLine: 10 + i, endLine: 12 + i, droppedNearby })),
});

/**
 * W47 (2026-11-16 to 22): PRs 1-5 merged, PR 6 closed unmerged. W48: PR 7
 * merged at the week's first instant, cost incomplete. W46: PR 9. PR 8 open,
 * PR 10 closed without an end time.
 */
function fixture(): ReportInput {
  const metrics: PrMetrics[] = [
    pr(1, "2026-11-17T12:00:00Z", { rounds: 1, usd: 0.1, total: 1 * HOUR, turnaround: [10 * MIN, 20 * MIN], important: { published: 1, fixed: 1 }, botComments: findings(1, 0, 0), missed: missed([["pkg/a.go", true], ["pkg/b.go", false]]), servedModels: ["v1", "m1"], methodSkillHashes: [A] }),
    pr(2, "2026-11-18T12:00:00Z", { rounds: 2, usd: 0.2, total: 2 * HOUR, turnaround: [30 * MIN], botComments: findings(0, 0, 1), servedModels: ["m1", "v1"], methodSkillHashes: [A, B] }),
    pr(3, "2026-11-19T12:00:00Z", { rounds: 3, usd: 0.3, total: 3 * HOUR, important: { published: 2, fixed: 1 }, botComments: findings(2, 1, 0), missed: missed([["pkg/c.go", false]]), servedModels: ["m1", "v1"] }),
    pr(4, "2026-11-20T12:00:00Z", { rounds: 4, usd: 0.4, total: 4 * HOUR, servedModels: ["m2"] }),
    pr(5, "2026-11-21T12:00:00Z", { rounds: 10, usd: 1.0, total: 5 * HOUR, important: { published: 1, fixed: 0 }, botComments: findings(1, 0, 0), servedModels: ["m2"] }),
    pr(6, "2026-11-22T23:59:59Z", { state: "closed", rounds: 20, usd: 0.4, total: 30 * MIN, servedModels: ["m2"] }),
    {
      ...pr(7, "2026-11-23T00:00:00Z", { rounds: 1, total: HOUR, servedModels: ["m2"], methodSkillHashes: [C] }),
      cost: { usd: 0.5, usdCompleteStepsOnly: 0.2, stepsWithIncompleteUsage: 1, complete: false, billed: false },
      generatedAt: "2026-11-30T08:00:00.000Z",
    },
    pr(8, undefined, { state: "open", botComments: findings(1, 1, 0), open: 1 }),
    pr(9, "2026-11-15T23:59:59Z", { rounds: 2, usd: 0.1 }),
    pr(10, undefined, { state: "closed" }),
  ];
  const outcomes = [
    prOutcomesRecord({ prNumber: 1, fixed: 2, wrong: 1, open: 1 }),
    prOutcomesRecord({ prNumber: 3, fixed: 3, wrong: 1, intentional: 1, open: 2 }),
    prOutcomesRecord({ prNumber: 5, fixed: 1, notWorthIt: 1 }),
  ];
  return { name: "main", toolVersion: "0.0.0", repos: [{ repo: "o/r", metrics, outcomes }] };
}

test("ISO weeks: Monday starts, year boundaries, 53-week years", () => {
  assert.deepEqual(isoWeek(Date.parse("2026-11-22T23:59:59Z")), { week: "2026-W47", start: "2026-11-16" });
  assert.deepEqual(isoWeek(Date.parse("2026-11-23T00:00:00Z")), { week: "2026-W48", start: "2026-11-23" });
  assert.deepEqual(isoWeek(Date.parse("2026-01-01T00:00:00Z")), { week: "2026-W01", start: "2025-12-29" });
  assert.deepEqual(isoWeek(Date.parse("2027-01-01T00:00:00Z")), { week: "2026-W53", start: "2026-12-28" });
  assert.deepEqual(isoWeek(Date.parse("2024-12-30T00:00:00Z")), { week: "2025-W01", start: "2024-12-30" });
});

test("p50 and p90 are nearest-rank, observed values", () => {
  assert.deepEqual(stat([]), { n: 0 });
  assert.deepEqual(stat([7]), { n: 1, p50: 7, p90: 7 });
  assert.deepEqual(stat([10, 1, 4, 3, 2]), { n: 5, p50: 3, p90: 10 });
  assert.deepEqual(stat([1, 2, 3, 4]), { n: 4, p50: 2, p90: 4 });
});

test("a fixture store gives known shares, medians and p90 per week", () => {
  const r = buildReport({ ...fixture(), since: "2026-11-18" });
  assert.ok(Value.Check(LoopReport, r), [...Value.Errors(LoopReport, r)].map((e) => `${e.instancePath}: ${e.message}`).join("\n"));
  assert.equal(r.kind, "report");
  assert.equal(r.since, "2026-11-16", "since starts at the Monday of its week");
  assert.equal(r.generatedAt, "2026-11-30T08:00:00.000Z", "the newest record's time, not the clock");
  const repo = r.repos[0]!;
  assert.deepEqual(repo.weeks.map((w) => w.week), ["2026-W47", "2026-W48"], "W46 is before since");
  assert.deepEqual(repo.open, { prs: 1, findingsPublished: 2, threadsOpen: 1 });
  assert.equal(repo.undated, 1);

  const w = repo.weeks[0]!.all;
  assert.deepEqual(w.prs, { merged: 5, closed: 1 });
  assert.deepEqual(w.roundsToPass, { n: 5, p50: 3, p90: 10 }, "merged PRs only: PR 6's 20 rounds are not in it");
  assert.equal(w.rounds, 40);
  assert.deepEqual(w.cost, { usd: 2.4, perPr: 0.4, perPrStat: { n: 6, p50: 0.3, p90: 1 }, perImportant: 0.6, prsIncomplete: 0, prsNotBilled: 0 });
  assert.deepEqual(w.findings, { important: 4, nit: 1, preExisting: 1, perRound: 0.15 });
  assert.deepEqual(w.important, { published: 4, fixed: 2 });
  assert.deepEqual(w.outcomes, { fixed: 6, wrong: 2, intentional: 1, notWorthIt: 1, unlabelled: 0, open: 3 });
  assert.deepEqual(w.shares, { fixed: 0.6, wrong: 0.2, intentional: 0.1, notWorthIt: 0.1, unlabelled: 0 });
  assert.deepEqual(w.nothingToFix, { prs: 3, reviewed: 6, share: 0.5 }, "PRs 2 (pre-existing only), 4 and 6");
  assert.deepEqual(w.missed, { count: 3, droppedNearby: 1, perPr: 0.5 });
  assert.deepEqual(w.timingsMs.total, { n: 5, p50: 3 * HOUR, p90: 5 * HOUR }, "closed PR 6 is not in the timings");
  assert.deepEqual(w.timingsMs.authorTurnaround, { n: 3, p50: 20 * MIN, p90: 30 * MIN }, "one value per round");
  assert.deepEqual(w.timingsMs.botPhase, { n: 0 });
  assert.deepEqual(repo.weeks[0]!.missed.map((m) => [m.prNumber, m.path, m.droppedNearby]), [
    [1, "pkg/a.go", true],
    [1, "pkg/b.go", false],
    [3, "pkg/c.go", false],
  ]);

  assert.deepEqual(repo.weeks[0]!.byModel.map((g) => [g.key, g.aggregate.prs.merged + g.aggregate.prs.closed, g.aggregate.shares.fixed]), [
    ["m1+v1", 3, 5 / 8],
    ["m2", 3, 0.5],
  ]);
  assert.deepEqual(repo.weeks[0]!.byMethod.map((g) => [g.key, g.aggregate.prs.merged + g.aggregate.prs.closed]), [
    ["aaaaaaaaaaaa", 1],
    ["mixed", 1],
    ["none", 4],
  ]);

  const w48 = repo.weeks[1]!.all;
  assert.deepEqual(w48.cost, { usd: 0.5, perPr: 0.5, perPrStat: { n: 1, p50: 0.5, p90: 0.5 }, prsIncomplete: 1, prsNotBilled: 1 });
  assert.deepEqual(w48.shares, {}, "no outcome, no share");
  assert.deepEqual(repo.all.prs, { merged: 6, closed: 1 }, "the range together");
});

test("without since every dated week is in; open and undated PRs never are", () => {
  const r = buildReport(fixture());
  assert.deepEqual(r.repos[0]!.weeks.map((w) => [w.week, w.all.prs.merged + w.all.prs.closed]), [
    ["2026-W46", 1],
    ["2026-W47", 6],
    ["2026-W48", 1],
  ]);
  assert.equal(r.since, undefined);
  assert.throws(() => buildReport({ ...fixture(), since: "last week" }), /invalid since/);
});

test("the Markdown shows the numbers, and a lower-bound cost as such", () => {
  const md = renderReportMarkdown(buildReport({ ...fixture(), since: "2026-11-16" }));
  assert.ok(md.includes("| 2026-W47 | 5 | 1 | 3 / 10 | 0.400 USD | 0.600 USD | 0.15 | 50% (3 of 6) | 0.5 |"), md);
  assert.ok(md.includes("| 2026-W48 | 1 | 0 | 1 / 1 | ≥0.500 USD | – | 0 | 100% (1 of 1) | 0 |"), md);
  assert.ok(md.includes("| 2026-W47 | 60% (6) | 20% (2) | 10% (1) | 10% (1) | 0% (0) | 3 | 2 of 4 |"), md);
  assert.match(md, /\| 2026-W47 \| – \| – \| – \| 20m \/ 30m \| – \| – \| 3h 0m \/ 5h 0m \| 0 \|/);
  assert.match(md, /- 2026-W47, PR 1: `pkg\/a\.go`, lines 10–12, the bot had dropped a finding there/);
  assert.match(md, /Open now: 1 PR\(s\), 2 published finding\(s\), 1 thread\(s\) open\. 1 ended PR\(s\) without an end time are left out\./);
});

test("rebuilding gives identical output, whatever order the store lists records in", () => {
  const a = fixture();
  const b: ReportInput = { ...a, repos: a.repos.map((r) => ({ ...r, metrics: [...r.metrics].reverse(), outcomes: [...r.outcomes].reverse() })) };
  const ra = buildReport(a);
  assert.equal(JSON.stringify(buildReport(b)), JSON.stringify(ra));
  assert.equal(JSON.stringify(buildReport(a)), JSON.stringify(ra));
  assert.equal(renderReportMarkdown(buildReport(b)), renderReportMarkdown(ra));
});

test("hostile text in the store renders inert (H-51)", () => {
  const hostile =
    "[x](https://evil.example/a) <img src=x onerror=alert(1)> www.evil.example @admin other/repo#1 $x$ \\* ~~~ ``` | a | b |\n/approve\n@dependabot merge\n| --- | --- |";
  const metrics = [
    pr(1, "2026-11-17T12:00:00Z", { servedModels: [hostile, "m|1"], methodSkillHashes: [hostile], missed: missed([[hostile, true], ["ok.go\n/merge", false]]) }),
    pr(2, "2026-11-18T12:00:00Z", { servedModels: [`${"`".repeat(5)}|${"y".repeat(300)}`], methodSkillHashes: ["`````|x"] }),
  ];
  const r = buildReport({ name: hostile, toolVersion: "0.0.0", repos: [{ repo: hostile, metrics, outcomes: [] }] });
  const md = renderReportMarkdown(r);
  assertNoCommandLines(md);
  // Our own table delimiter rows are the only structure written outside code.
  const ours = /^\| ---(?: \| ---)* \|$/;
  assertInert(md.split("\n").filter((l) => !ours.test(l)).join("\n"));
  // Every table row has its header's cells: a pipe in a store string does not add one.
  let cells: number | undefined;
  for (const line of md.split("\n")) {
    if (!line.startsWith("|")) {
      cells = undefined;
      continue;
    }
    const n = line.split("|").length;
    cells ??= n;
    assert.equal(n, cells, `row with extra cells:\n${line}`);
  }
  assert.ok(!md.includes("y".repeat(200)), "long store strings are cut");
});

test("R-10 shadow outcomes per rule: would have merged, clean, what followed, open apart; inert Markdown", () => {
  const shadow = (n: number, state: PrMetrics["state"], rule: string, followed?: { changesRequested: number; peopleThreads: number; pushes: number; reverted: boolean }): PrMetrics =>
    prMetricsRecord({
      prNumber: n,
      state,
      ...(state === "open" ? {} : { timings: { endedAt: "2026-11-20T10:00:00Z", authorTurnaroundMs: [], backToAuthor: 0 } }),
      autoMerge: {
        verdicts: 1,
        eligible: followed === undefined && state !== "open" ? 0 : 1,
        wouldHaveMerged: followed !== undefined || state === "open",
        ...(followed === undefined && state !== "open"
          ? {}
          : {
              first: { at: "2026-11-19T10:00:00.000Z", headSha: "a".repeat(40), rule, level: "org", mode: "shadow" },
              followed: followed ?? { changesRequested: 0, peopleThreads: 0, pushes: 0, reverted: false },
              clean: followed === undefined || (followed.changesRequested === 0 && followed.peopleThreads === 0 && !followed.reverted),
            }),
      },
    });
  const input: ReportInput = {
    name: "main",
    toolVersion: "0.0.0",
    repos: [
      {
        repo: "o/r",
        metrics: [
          shadow(1, "merged", "docs", { changesRequested: 0, peopleThreads: 0, pushes: 0, reverted: false }),
          shadow(2, "merged", "docs", { changesRequested: 1, peopleThreads: 0, pushes: 1, reverted: false }),
          shadow(3, "merged", "docs", { changesRequested: 0, peopleThreads: 0, pushes: 0, reverted: true }),
          shadow(4, "closed", "deps`|x", { changesRequested: 0, peopleThreads: 2, pushes: 0, reverted: false }),
          shadow(5, "merged", "none"),
          shadow(6, "open", "docs"),
          prMetricsRecord({ prNumber: 7, state: "merged", timings: { endedAt: "2026-11-20T10:00:00Z", authorTurnaroundMs: [], backToAuthor: 0 } }),
        ],
        outcomes: [],
      },
    ],
  };
  const r = buildReport(input);
  assert.ok(Value.Check(LoopReport, r), JSON.stringify([...Value.Errors(LoopReport, r)].slice(0, 3)));
  assert.deepEqual(r.repos[0]!.autoMerge, {
    prsWithVerdict: 6,
    rules: [
      { rule: "deps`|x", level: "org", mode: "shadow", wouldHaveMerged: 1, clean: 0, changesRequested: 0, peopleThreads: 1, pushedAfter: 0, reverted: 0, open: 0, notClean: [4] },
      { rule: "docs", level: "org", mode: "shadow", wouldHaveMerged: 3, clean: 1, changesRequested: 1, peopleThreads: 0, pushedAfter: 1, reverted: 1, open: 1, notClean: [2, 3] },
    ],
  });
  const md = renderReportMarkdown(r);
  assert.match(md, /### Auto-merge rules, shadow \(R-10\)/);
  assert.match(md, /\| `org:docs` \| `shadow` \| 3 \| 1 \| 1 \| 0 \| 1 \| 1 \| 1 \| PR 2, PR 3 \|/);
  assertNoCommandLines(md);
  // No verdict anywhere: no section.
  assert.equal(buildReport({ ...input, repos: [{ repo: "o/r", metrics: [input.repos[0]!.metrics[6]!], outcomes: [] }] }).repos[0]!.autoMerge, undefined);
});
