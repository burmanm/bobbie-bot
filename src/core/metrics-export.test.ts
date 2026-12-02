import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  buildMetricFamilies,
  capValues,
  formatNumber,
  type MetricFamily,
  type MetricsInput,
  metricsStartTime,
  prMethod,
  prModel,
  renderOpenMetrics,
  renderOtlpJson,
  seriesCount,
  stepModel,
} from "./metrics-export.ts";
import type { StepRecord } from "./run-record.ts";
import { finding, findingOutcome, prMetricsRecord, prOutcomesWith, runRecordWith } from "./test-fixtures.ts";

const HASH = "abcdef0123456789".repeat(4);

function step(over: Partial<StepRecord> & { servedModels: string[] }): StepRecord {
  return {
    name: "review:all",
    role: "reviewer",
    configuredModel: "p/m",
    outcome: "ok",
    usage: { turns: 3, input: 1000, output: 200, cacheRead: 50, cacheWrite: 10, costUsd: 0.25, costIsBilled: true, wallMs: 60_000 },
    usageComplete: true,
    rejectedCalls: [],
    ...over,
  };
}

function input(): MetricsInput {
  const published = runRecordWith({
    pr: 1,
    runId: "1",
    at: "2026-11-10T10:00:00Z",
    findings: [
      finding({ tag: "important", status: "published" }),
      finding({ tag: "nit", status: "refuted", statusReason: "evidence not found" }),
      finding({ tag: "important", status: "refuted", statusReason: "x", verdict: { verdict: "refuted", reasoning: "r", evidence: [] } }),
    ],
  });
  published.run.result.publishedCommentIds = ["11"];
  published.metrics.wallMs = 90_000;
  published.run.steps = [step({ servedModels: ["vendor/model-a"] }), step({ role: "verifier", servedModels: ["vendor/model-b"], usageComplete: false, usage: { ...step({ servedModels: [] }).usage, costUsd: 9, costIsBilled: false } })];
  published.run.waiting = { headSeenAt: "2026-11-10T09:50:00Z", ci: "passed", ciCompletedAt: "2026-11-10T09:58:00Z", reviewStartedAt: "2026-11-10T10:00:00Z" };
  published.questions = [{ body: "q", locations: [] }];
  const skipped = runRecordWith({ pr: 2, runId: "2", at: "2026-11-11T10:00:00Z" });
  skipped.run.result = { checkConclusion: "skipped", summary: "s", publishedCommentIds: [] };
  const merged = prMetricsRecord({
    prNumber: 1,
    state: "merged",
    rounds: 2,
    servedModels: ["vendor/model-b", "vendor/model-a"],
    methodSkillHashes: [HASH],
    cost: { usd: 0.25, usdCompleteStepsOnly: 0.25, stepsWithIncompleteUsage: 1, complete: false, billed: false },
    humanThreads: { total: 3, changed: 2 },
    missed: { count: 2, droppedNearby: 1, locations: [] },
    timings: { endedAt: "2026-11-12T00:00:00Z", timeToFirstBotReviewMs: 120_000, totalMs: 3_600_000, authorTurnaroundMs: [400_000, 500_000], humanReviewMs: 7_200_000, backToAuthor: 1 },
  });
  const open = prMetricsRecord({ prNumber: 2, state: "open" });
  return {
    reviewer: "main",
    version: "1.2.3",
    repos: [
      {
        repo: "o/r",
        records: [published, skipped],
        prMetrics: [merged, open],
        outcomes: [prOutcomesWith(1, [findingOutcome({ tag: "important" }), findingOutcome({ tag: "nit", outcome: undefined, actorRole: undefined, signal: undefined })])],
      },
    ],
  };
}

const lines = (text: string, prefix: string) => text.split("\n").filter((l) => l.startsWith(prefix));
const value = (text: string, series: string) => {
  const l = text.split("\n").find((x) => x.startsWith(`${series} `));
  assert.ok(l !== undefined, `no sample ${series}`);
  return l.slice(series.length + 1);
};

describe("O-5 metrics export (R-7 step 1)", () => {
  const families = buildMetricFamilies(input());
  const text = renderOpenMetrics(families);
  const base = 'repo="o/r",reviewer="main"';

  test("per run: results, steps by role/model/usage, cost (incomplete adds 0), tokens, findings by tag and split status", () => {
    assert.equal(value(text, `review_bot_runs_total{${base},result="published"}`), "1");
    assert.equal(value(text, `review_bot_runs_total{${base},result="skipped"}`), "1");
    assert.equal(value(text, `review_bot_runs_total{${base},result="failed"}`), "0", "zero-filled");
    assert.equal(value(text, `review_bot_steps_total{${base},role="verifier",model="vendor/model-b",usage="incomplete"}`), "1");
    assert.equal(value(text, `review_bot_cost_usd_total{${base},role="reviewer",model="vendor/model-a",billed="true"}`), "0.25");
    assert.equal(value(text, `review_bot_cost_usd_total{${base},role="verifier",model="vendor/model-b",billed="false"}`), "0");
    assert.equal(value(text, `review_bot_tokens_total{${base},role="reviewer",model="vendor/model-a",kind="cache_read"}`), "50");
    assert.equal(value(text, `review_bot_findings_total{${base},tag="nit",status="refuted-grounding"}`), "1");
    assert.equal(value(text, `review_bot_findings_total{${base},tag="important",status="refuted-verifier"}`), "1");
    assert.equal(value(text, `review_bot_findings_total{${base},tag="important",status="published"}`), "1");
    assert.equal(lines(text, "review_bot_findings_total{").length, 3 * 8, "every tag × status");
    assert.equal(value(text, `review_bot_questions_total{${base}}`), "1");
    assert.equal(value(text, `review_bot_run_duration_seconds_bucket{${base},result="published",le="120.0"}`), "1");
    assert.equal(value(text, `review_bot_run_duration_seconds_bucket{${base},result="published",le="60.0"}`), "0");
    assert.equal(value(text, `review_bot_ci_wait_seconds_sum{${base}}`), "480");
    assert.equal(value(text, `review_bot_queue_wait_seconds_sum{${base}}`), "120");
  });

  test("per PR: ended PRs only, model key and method, outcomes with none, missed and threads split, timings", () => {
    const pr = `model="vendor/model-a+vendor/model-b",method="${HASH.slice(0, 12)}"`;
    assert.equal(value(text, `review_bot_prs_closed_total{${base},state="merged",${pr}}`), "1");
    assert.equal(value(text, `review_bot_prs_closed_total{${base},state="closed",${pr}}`), "0");
    assert.equal(value(text, `review_bot_prs_open{${base}}`), "1");
    assert.equal(value(text, `review_bot_finding_outcomes_total{${base},tag="important",outcome="wrong",actor_role="maintainer",${pr}}`), "1");
    assert.equal(value(text, `review_bot_finding_outcomes_total{${base},tag="nit",outcome="none",actor_role="none",${pr}}`), "1");
    assert.equal(lines(text, "review_bot_finding_outcomes_total{").length, 72, "3 × 6 × 4 for the one model/method pair");
    assert.equal(value(text, `review_bot_missed_findings_total{${base},dropped_nearby="true",${pr}}`), "1");
    assert.equal(value(text, `review_bot_missed_findings_total{${base},dropped_nearby="false",${pr}}`), "1");
    assert.equal(value(text, `review_bot_human_threads_total{${base},changed="false"}`), "1");
    assert.equal(value(text, `review_bot_pr_rounds_bucket{${base},state="merged",le="2.0"}`), "1");
    assert.equal(value(text, `review_bot_pr_cost_usd_count{${base},usage="incomplete"}`), "1");
    assert.equal(value(text, `review_bot_pr_time_to_first_bot_review_seconds_sum{${base},state="merged"}`), "120");
    assert.equal(value(text, `review_bot_pr_bot_phase_seconds_count{${base},state="merged"}`), "0", "a timing the PR does not have is not observed");
    assert.equal(value(text, `review_bot_pr_author_turnaround_seconds_count{${base}}`), "2");
    assert.equal(value(text, `review_bot_pr_human_review_seconds_sum{${base}}`), "7200");
    assert.equal(value(text, `review_bot_pr_back_to_author_total{${base}}`), "1");
    assert.equal(value(text, 'review_bot_build_info{version="1.2.3"}'), "1");
  });

  test("OpenMetrics shape: TYPE/UNIT/HELP per family, cumulative buckets ending in +Inf = count, # EOF", () => {
    assert.ok(text.endsWith("# EOF\n"));
    assert.match(text, /^# TYPE review_bot_runs counter\n# HELP review_bot_runs /);
    assert.match(text, /\n# TYPE review_bot_cost_usd counter\n# UNIT review_bot_cost_usd usd\n/);
    assert.match(text, /\n# TYPE review_bot_run_duration_seconds histogram\n# UNIT review_bot_run_duration_seconds seconds\n/);
    const buckets = lines(text, `review_bot_pr_author_turnaround_seconds_bucket{${base}`).map((l) => Number(l.split(" ").pop()));
    assert.deepEqual(buckets, [...buckets].sort((a, b) => a - b), "cumulative");
    assert.equal(value(text, `review_bot_pr_author_turnaround_seconds_bucket{${base},le="+Inf"}`), "2");
    assert.ok(!/\d{13}/.test(text.replace(/\d{13,}/g, (m) => (m.length > 20 ? "" : m))), "no timestamps");
    assert.ok(!/review_bot_harvest/.test(text.split("\n").filter((l) => !l.startsWith("#")).join("\n")), "no harvest gauges without a harvest run");
  });

  test("the same store gives the same bytes", () => {
    assert.equal(renderOpenMetrics(buildMetricFamilies(input())), text);
  });

  test("labels: never free text; odd model ids and hashes become fixed values; label values escaped", () => {
    assert.equal(stepModel([]), "unknown");
    assert.equal(stepModel(["a/b", "a/c"]), "multiple");
    assert.equal(stepModel(['x" } evil{']), "invalid");
    assert.equal(prModel(prMetricsRecord({ prNumber: 1, servedModels: [] })), "unknown");
    assert.equal(prMethod(prMetricsRecord({ prNumber: 1, methodSkillHashes: [HASH, "f".repeat(64)] })), "mixed");
    assert.equal(prMethod(prMetricsRecord({ prNumber: 1, methodSkillHashes: ["not-hex"] })), "unknown");
    const i = input();
    i.repos[0]!.records[0]!.run.steps[0]!.servedModels = ['x"\n'];
    const t = renderOpenMetrics(buildMetricFamilies(i));
    assert.ok(t.includes('model="invalid"'));
    assert.ok(!t.includes('x"'));
  });

  test("model and method are capped at 10 values per repository: the 9 most recent, then other", () => {
    const seen = new Map(Array.from({ length: 12 }, (_, k) => [`m${k}`, `2026-11-${String(k + 1).padStart(2, "0")}`] as [string, string]));
    const cap = capValues(seen);
    assert.equal(cap("m11"), "m11");
    assert.equal(cap("m3"), "m3");
    assert.equal(cap("m2"), "other");
    assert.equal(new Set([...seen.keys()].map(cap)).size, 10);
    const small = capValues(new Map([["a", "1"]]));
    assert.equal(small("a"), "a");
  });

  test("cardinality stays within O-5's budget: about 750 series per repository and reviewer with 2 models and 2 hashes", () => {
    const i = input();
    const r = i.repos[0]!;
    const run2 = structuredClone(r.records[0]!);
    run2.run.steps = [step({ servedModels: ["vendor/model-c"] }), step({ role: "verifier", servedModels: ["vendor/model-d"] })];
    const pr2 = prMetricsRecord({ prNumber: 3, state: "closed", servedModels: ["vendor/model-c"], methodSkillHashes: ["1".repeat(64)], timings: { endedAt: "2026-11-13T00:00:00Z", authorTurnaroundMs: [], backToAuthor: 0 } });
    const many: MetricsInput = { ...i, repos: [{ ...r, records: [...r.records, run2], prMetrics: [...r.prMetrics, pr2] }] };
    const n = seriesCount(buildMetricFamilies(many));
    assert.ok(n > 400 && n <= 800, `${n} series`);
  });

  test("harvest health gauges only when the harvest run gives them", () => {
    const t = renderOpenMetrics(
      buildMetricFamilies({ ...input(), harvest: [{ repo: "o/r", lastRunAt: "2026-12-01T00:00:10Z", lastSuccessAt: "2026-12-01T00:00:10Z", durationMs: 4500, refusedArtifacts: 1, errors: 0 }] }),
    );
    assert.equal(value(t, `review_bot_harvest_last_success_timestamp_seconds{${base}}`), String(Date.parse("2026-12-01T00:00:10Z") / 1000));
    assert.equal(value(t, `review_bot_harvest_duration_seconds{${base}}`), "4.5");
    assert.equal(value(t, `review_bot_harvest_refused_artifacts{${base}}`), "1");
  });

  test("numbers: integers plainly, fractions without float noise", () => {
    assert.equal(formatNumber(3), "3");
    assert.equal(formatNumber(0.1 + 0.2), "0.3");
  });

  test("OTLP JSON: cumulative monotonic sums, gauges, explicit-bucket histograms, start time the earliest record, OTel names", () => {
    const i = input();
    const start = metricsStartTime(i)!;
    assert.equal(start, "2026-11-10T10:00:00.000Z");
    const body = renderOtlpJson(families, { resource: { namespace: "o", instance: "o/reports" }, startTime: start, time: "2026-12-01T00:00:00Z", version: "1.2.3" }) as {
      resourceMetrics: Array<{ resource: { attributes: Array<{ key: string; value: { stringValue: string } }> }; scopeMetrics: Array<{ metrics: Array<Record<string, any>> }> }>;
    };
    const rm = body.resourceMetrics[0]!;
    assert.deepEqual(
      rm.resource.attributes.map((a) => [a.key, a.value.stringValue]),
      [
        ["service.name", "review-bot-harvest"],
        ["service.namespace", "o"],
        ["service.instance.id", "o/reports"],
      ],
    );
    const byName = new Map(rm.scopeMetrics[0]!.metrics.map((m) => [m.name as string, m]));
    const runs = byName.get("review_bot.runs")!;
    assert.equal(runs.unit, "{run}");
    assert.equal(runs.sum.aggregationTemporality, 2);
    assert.equal(runs.sum.isMonotonic, true);
    const p = runs.sum.dataPoints.find((d: any) => d.attributes.some((a: any) => a.value.stringValue === "published"));
    assert.equal(p.asInt, "1");
    assert.equal(p.startTimeUnixNano, `${Date.parse(start)}000000`);
    assert.equal(p.timeUnixNano, `${Date.parse("2026-12-01T00:00:00Z")}000000`);
    assert.equal(byName.get("review_bot.cost_usd")!.unit, "{USD}");
    assert.ok(byName.get("review_bot.cost_usd")!.sum.dataPoints.every((d: any) => typeof d.asDouble === "number"));
    const h = byName.get("review_bot.run.duration")!;
    assert.equal(h.unit, "s");
    const hp = h.histogram.dataPoints.find((d: any) => d.count === "1");
    assert.equal(hp.bucketCounts.length, hp.explicitBounds.length + 1, "per-bucket counts with the overflow bucket");
    assert.equal(hp.bucketCounts.reduce((a: number, b: string) => a + Number(b), 0), 1);
    assert.ok(byName.get("review_bot.prs_open")!.gauge !== undefined);
  });

  test("every family has an OTel name whose default translation gives the Prometheus name (O-5)", () => {
    const translate = (f: MetricFamily) => {
      const n = f.otel.name.replace(/\./g, "_");
      const unit = f.otel.unit === "s" ? "_seconds" : "";
      const total = f.type === "counter" ? "_total" : "";
      return `${n}${n.endsWith(unit) ? "" : unit}${total}`;
    };
    for (const f of families) assert.equal(translate(f), f.type === "counter" ? `${f.name}_total` : f.name, f.name);
  });
});
