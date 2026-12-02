/** The console's data (R-8 step 1): from the store alone, the report's JSON, per PR runs and a timeline, deterministic. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";
import { buildConsole } from "./console.ts";
import { consoleFixture, HOSTILE_REASON, HOSTILE_TITLE } from "./console-testing.ts";
import { buildReport, LoopReport } from "./report.ts";

test("organizations, repositories and PRs from the store; the report is the Loop A report's JSON", () => {
  const input = consoleFixture();
  const c = buildConsole(input);
  assert.deepEqual(c.orgs, [
    { owner: "acme", repos: ["acme/widget"] },
    { owner: "other", repos: ["other/tool"] },
  ]);
  assert.deepEqual(c.report, buildReport({ name: "main", toolVersion: "0.0.0", repos: input.repos }));
  assert.ok(Value.Check(LoopReport, c.report));
  assert.deepEqual(c.repos.map((r) => [r.repo, r.prs.map((p) => `${p.number}:${p.state}`)]), [
    ["acme/widget", ["7:merged", "8:open", "9:unknown"]],
    ["other/tool", ["1:closed"]],
  ]);
  assert.equal(c.generatedAt, "2026-11-30T00:00:00.000Z", "the newest data time, not the clock");
});

test("a PR's runs, findings with their outcomes, and its timeline in time order", () => {
  const pr = buildConsole(consoleFixture()).repos[0]!.prs[0]!;
  assert.deepEqual(
    pr.runs.map((r) => [r.runId, r.conclusion, r.published.important, r.costUsd, r.models, r.autoMerge?.eligible ?? null]),
    [
      ["101", "success", 1, 0.42, ["vendor/model-a"], null],
      ["102", "success", 0, 0, [], true],
    ],
  );
  const published = pr.findings.find((f) => f.status === "published")!;
  assert.equal(published.title, HOSTILE_TITLE, "kept as is; the pages escape it");
  assert.equal(published.outcome, "wrong");
  assert.equal(published.reason, HOSTILE_REASON);
  assert.equal(pr.findings.find((f) => f.status === "refuted")!.statusReason, "the verifier disproved it");
  assert.deepEqual(
    pr.timeline.map((e) => `${e.at.slice(0, 16)} ${e.kind}`),
    [
      "2026-11-17T09:00 ready",
      "2026-11-17T10:01 run",
      "2026-11-17T10:01 bot-review",
      "2026-11-17T15:00 outcome",
      "2026-11-18T10:01 run",
      "2026-11-18T10:01 verdict",
      "2026-11-18T10:01 would-merge",
      "2026-11-18T12:00 human-request",
      "2026-11-19T09:00 ended",
    ],
  );
  assert.equal(pr.timeline.at(-1)!.text, "Merged, later reverted");
  assert.equal(pr.timeline.find((e) => e.kind === "outcome")!.detail, HOSTILE_REASON);
  const gateOnly = buildConsole(consoleFixture()).repos[0]!.prs[2]!;
  assert.deepEqual(gateOnly.timeline.map((e) => e.text), ["Run 104 on 5555555, round 1, full: skipped (not-authorized)"]);
});

test("the same store gives the same bytes, and no clock is read", () => {
  const realNow = Date.now;
  Date.now = () => {
    throw new Error("the console read the clock");
  };
  try {
    const a = JSON.stringify(buildConsole(consoleFixture()));
    const input = consoleFixture();
    // Input order does not matter.
    const b = JSON.stringify(buildConsole({ ...input, repos: [...input.repos].reverse().map((r) => ({ ...r, records: [...r.records].reverse(), metrics: [...r.metrics].reverse() })) }));
    assert.equal(a, b);
  } finally {
    Date.now = realNow;
  }
});
