/**
 * A fixture store's contents for the console (R-8): two organizations, a
 * merged PR with runs, outcomes, a missed finding, an auto-merge verdict
 * and hostile text from the PR, the model and a reply; an open PR; a PR
 * with only a gate record. Tests only.
 */
import type { ConsoleInput } from "./console.ts";
import type { PrOutcomes } from "./outcomes.ts";
import type { PrMetrics } from "./pr-metrics.ts";
import { gateRunRecord, type RunRecord, runMetrics } from "./run-record.ts";
import { finding, findingOutcome, prMetricsRecord } from "./test-fixtures.ts";

export const HOSTILE_TITLE = `<img src=x onerror=alert(1)> [click](https://evil.test/x) @everyone`;
export const HOSTILE_REASON = `[wrong] <script>alert(2)</script> see https://evil.test/y`;
export const HOSTILE_PATH = `pkg/"><svg onload=alert(3)>.go`;
const FP = "f".repeat(64);
const H = (c: string) => c.repeat(40);

function record(o: { repo: string; pr: number; runId: string; at: string; head: string; conclusion?: "success" | "skipped" | "neutral"; skipKind?: string }): RunRecord {
  const at = new Date(o.at);
  const r = gateRunRecord({
    repo: o.repo,
    prNumber: o.pr,
    baseSha: H("1"),
    headSha: o.head,
    runId: o.runId,
    trigger: "pull_request_target",
    startedAt: at,
    finishedAt: new Date(at.getTime() + 60_000),
    conclusion: "skipped",
    summary: "x",
    kind: "superseded",
    piVersion: "1.5.2",
    botVersion: "0.0.0",
    fingerprintVersion: 1,
  });
  r.run.result = { checkConclusion: o.conclusion ?? "success", summary: `Reviewed ${o.head.slice(0, 7)}.`, publishedCommentIds: [] };
  if (o.skipKind !== undefined) r.run.result.skipKind = o.skipKind;
  return r;
}

export function consoleFixture(): ConsoleInput {
  const widget = "acme/widget";
  const r1 = record({ repo: widget, pr: 7, runId: "101", at: "2026-11-17T10:00:00Z", head: H("2") });
  r1.findings = [
    finding({ fingerprint: FP, status: "published", tag: "important", title: HOSTILE_TITLE, locations: [{ path: HOSTILE_PATH, startLine: 3, endLine: 5 }] }),
    finding({ status: "refuted", statusReason: "the verifier disproved it", tag: "nit", locations: [{ path: "pkg/a.go", startLine: 9, endLine: 9 }] }),
  ];
  r1.run.steps = [
    {
      name: "review",
      role: "reviewer",
      configuredModel: "openrouter/vendor/model-a",
      servedModels: ["vendor/model-a"],
      outcome: "ok",
      usage: { turns: 1, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, costUsd: 0.42, costIsBilled: true, wallMs: 1000 },
      usageComplete: true,
      rejectedCalls: [],
    },
  ];
  r1.metrics = runMetrics(r1.findings, r1.run.steps, 60_000);
  r1.run.result.publishedCommentIds = ["900", "901"];
  const r2 = record({ repo: widget, pr: 7, runId: "102", at: "2026-11-18T10:00:00Z", head: H("3") });
  r2.run.autoMerge = {
    headSha: H("3"),
    eligible: true,
    rule: { id: "docs", level: "repository", source: ".review/automerge.yaml", mode: "shadow" },
    blockers: [],
    rules: [{ id: "docs", level: "repository", source: ".review/automerge.yaml", mode: "shadow", eligible: true, failed: [] }],
    guards: { checked: 1, matched: [] },
    errors: [],
  };
  const r8 = record({ repo: widget, pr: 8, runId: "103", at: "2026-11-19T10:00:00Z", head: H("4") });
  r8.run.autoMerge = { headSha: H("4"), eligible: false, blockers: [`changes ${HOSTILE_PATH} (.github/**), which no rule may merge`], rules: [], guards: { checked: 1, matched: [] }, errors: [] };
  const gate9 = record({ repo: widget, pr: 9, runId: "104", at: "2026-11-19T11:00:00Z", head: H("5"), conclusion: "skipped", skipKind: "not-authorized" });
  const tool = "other/tool";
  const t1 = record({ repo: tool, pr: 1, runId: "201", at: "2026-11-10T10:00:00Z", head: H("6") });

  const m7: PrMetrics = prMetricsRecord({
    prNumber: 7,
    repo: widget,
    state: "merged",
    runs: { total: 2, published: 1, skipped: 0, failed: 0, quiet: 1 },
    rounds: 1,
    cost: { usd: 0.42, usdCompleteStepsOnly: 0.42, stepsWithIncompleteUsage: 0, complete: true, billed: true },
    servedModels: ["vendor/model-a"],
    botComments: { findings: { important: 1, nit: 0, preExisting: 0 }, replies: 0 },
    important: { published: 1, fixed: 0 },
    rejectedByPeople: { wrong: 1, intentional: 0, notWorthIt: 0 },
    humanThreads: { total: 2, changed: 1 },
    missed: { count: 1, droppedNearby: 1, locations: [{ path: HOSTILE_PATH, startLine: 20, endLine: 22, droppedNearby: true }] },
    autoMerge: {
      verdicts: 1,
      eligible: 1,
      wouldHaveMerged: true,
      first: { at: "2026-11-18T10:01:00.000Z", headSha: H("3"), rule: "docs", level: "repository", mode: "shadow" },
      followed: { changesRequested: 1, peopleThreads: 0, pushes: 0, reverted: true },
      clean: false,
    },
    timings: {
      readyAt: "2026-11-17T09:00:00Z",
      firstBotReviewAt: "2026-11-17T10:01:00Z",
      humanRequestAt: "2026-11-18T12:00:00Z",
      humanRequestBy: "label",
      endedAt: "2026-11-19T09:00:00Z",
      timeToFirstBotReviewMs: 3_660_000,
      botPhaseMs: 93_540_000,
      timeToHumanRequestMs: 97_200_000,
      authorTurnaroundMs: [3_600_000],
      humanReviewMs: 75_600_000,
      timeToFirstHumanReviewMs: 7_200_000,
      backToAuthor: 1,
      totalMs: 172_800_000,
    },
  });
  const m8: PrMetrics = prMetricsRecord({ prNumber: 8, repo: widget, state: "open", timings: { readyAt: "2026-11-19T09:00:00Z", authorTurnaroundMs: [], backToAuthor: 0 } });
  const m1: PrMetrics = prMetricsRecord({ prNumber: 1, repo: tool, state: "closed", timings: { readyAt: "2026-11-10T09:00:00Z", endedAt: "2026-11-11T09:00:00Z", authorTurnaroundMs: [], backToAuthor: 0 } });

  const o7: PrOutcomes = {
    tool: "review-bot",
    toolVersion: "0.0.0",
    repo: widget,
    generatedAt: "2026-11-30T00:00:00.000Z",
    kind: "outcomes",
    schemaVersion: 1,
    prNumber: 7,
    metrics: { published: 1, fixed: 0, wrong: 1, intentional: 0, notWorthIt: 0, unlabelled: 0, open: 0 },
    findings: [
      findingOutcome({
        fingerprint: FP,
        runId: "101",
        commentId: "901",
        outcome: "wrong",
        signal: "reply-prefix",
        actorRole: "maintainer",
        reason: HOSTILE_REASON,
        at: "2026-11-17T15:00:00Z",
        anchor: { path: HOSTILE_PATH, startLine: 3, endLine: 5 },
      }),
    ],
  };
  return {
    name: "main",
    toolVersion: "0.0.0",
    repos: [
      { repo: tool, metrics: [m1], outcomes: [], records: [t1] },
      { repo: widget, metrics: [m8, m7], outcomes: [o7], records: [gate9, r2, r8, r1] },
    ],
  };
}
