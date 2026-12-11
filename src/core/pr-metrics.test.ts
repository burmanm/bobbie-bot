/** Per-PR metrics (O-1): each per-PR row on a fixture timeline (R-3 step 3). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { encodeMarker } from "./marker.ts";
import { deriveOutcomes, type ReviewThread, type ThreadComment } from "./outcomes.ts";
import { PrMetrics, prMetrics, type PrMetricsInput, type PullTimeline, type TimelineEvent } from "./pr-metrics.ts";
import { gateRunRecord, RunRecord, runMetrics, type StepRecord } from "./run-record.ts";
import type { Finding } from "./schemas.ts";
import { finding } from "./test-fixtures.ts";

const BOT = "ai-review/main";
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);
const FP_C = "c".repeat(64);
const H = (n: number) => String(n).repeat(40);
const at = (hhmm: string) => `2026-11-20T${hhmm}:00Z`;
const HOUR = 3_600_000;
const MIN = 60_000;

const bot = { login: "review-bot[bot]", type: "Bot" };
const otherBot = { login: "dependabot[bot]", type: "Bot" };
const maint = { login: "maint", type: "User" };
const author = { login: "author", type: "User" };

function step(over: { model: string; cost: number; billed: boolean; complete: boolean; role?: "reviewer" | "verifier" }): StepRecord {
  return {
    name: over.role === "verifier" ? "verify:f1" : "review",
    role: over.role ?? "reviewer",
    configuredModel: over.model,
    servedModels: [over.model],
    outcome: "ok",
    usage: { turns: 1, input: 10, output: 10, cacheRead: 0, cacheWrite: 0, costUsd: over.cost, costIsBilled: over.billed, wallMs: 1000 },
    usageComplete: over.complete,
    rejectedCalls: [],
  };
}

function record(o: {
  runId: string;
  head: string;
  startedAt: string;
  ids?: string[];
  conclusion?: "success" | "skipped" | "neutral";
  findings?: Finding[];
  steps?: StepRecord[];
}): RunRecord {
  const r = gateRunRecord({
    repo: "o/r",
    prNumber: 7,
    baseSha: H(1),
    headSha: o.head,
    runId: o.runId,
    trigger: "pull_request_target",
    startedAt: new Date(o.startedAt),
    finishedAt: new Date(o.startedAt),
    conclusion: o.conclusion === "neutral" ? "neutral" : "skipped",
    summary: "x",
    kind: "superseded",
    piVersion: "1.5.2",
    botVersion: "0.0.0",
    fingerprintVersion: 1,
  });
  r.findings = o.findings ?? [];
  r.run.steps = o.steps ?? [];
  if (r.run.steps.length > 0) r.run.versions.methodSkillHash = "m1";
  r.metrics = runMetrics(r.findings, r.run.steps, 1000);
  r.run.result = { checkConclusion: o.conclusion ?? "success", summary: "ok", publishedCommentIds: o.ids ?? [] };
  assert.ok(Value.Check(RunRecord, r), JSON.stringify([...Value.Errors(RunRecord, r)].slice(0, 3)));
  return r;
}

function root(id: string, fp: string, run: string): ThreadComment {
  return { id, author: bot, association: "NONE", body: `**x**\n\n${encodeMarker({ kind: "finding", bot: BOT, run, fingerprint: fp, fingerprintVersion: 1 })}`, createdAt: at("10:30") };
}
function comment(id: string, by: { login: string; type: string }, body: string, t = at("12:00")): ThreadComment {
  return { id, author: by, association: by === maint ? "MEMBER" : "CONTRIBUTOR", body, createdAt: t };
}
function thread(comments: ThreadComment[], over: Partial<ReviewThread> = {}): ReviewThread {
  return { resolved: false, outdated: false, comments, ...over };
}

/**
 * PR 7, opened as draft at 09:00, ready at 10:00, back to draft 13:00–14:00.
 * Bot review 900 at 10:30 on H2 (run 100); a commit at 11:00; run 101 only
 * replies; a skipped, a failed and a quiet run; bot review 901 at 15:00 on H4
 * (run 105); a force push at 15:45. Review requested from a person at 15:50,
 * `review/human` at 16:00; the author comments at 16:30; changes requested at
 * 17:00; approved 18:00; merged 19:00.
 */
function fixture(): PrMetricsInput {
  const r100 = record({
    runId: "100",
    head: H(2),
    startedAt: at("10:10"),
    ids: ["900", "11", "12"],
    findings: [
      finding({ fingerprint: FP_A, status: "published", tag: "important", locations: [{ path: "pkg/a.go", startLine: 4, endLine: 4 }] }),
      finding({ fingerprint: FP_B, status: "published", tag: "nit", locations: [{ path: "pkg/b.go", startLine: 10, endLine: 12 }] }),
      finding({ fingerprint: "d".repeat(64), status: "refuted", statusReason: "verifier", locations: [{ path: "pkg/c.go", startLine: 22, endLine: 22 }] }),
    ],
    steps: [step({ model: "openrouter/x", cost: 0.5, billed: true, complete: true }), step({ model: "acp/bob", cost: 0, billed: false, complete: false, role: "verifier" })],
  });
  const r101 = record({ runId: "101", head: H(3), startedAt: at("11:05"), ids: ["31"], steps: [step({ model: "openrouter/x", cost: 0.1, billed: true, complete: true })] });
  const r102 = record({ runId: "102", head: H(3), startedAt: at("11:30"), conclusion: "skipped" });
  const r103 = record({ runId: "103", head: H(3), startedAt: at("12:00"), conclusion: "neutral" });
  const r104 = record({ runId: "104", head: H(3), startedAt: at("12:30") });
  const r105 = record({
    runId: "105",
    head: H(4),
    startedAt: at("14:50"),
    ids: ["901", "13"],
    findings: [finding({ fingerprint: FP_C, status: "published", tag: "nit", locations: [{ path: "pkg/f.go", startLine: 1, endLine: 1 }] })],
    steps: [step({ model: "openrouter/x", cost: 0.25, billed: true, complete: true })],
  });
  const records = [r100, r101, r102, r103, r104, r105];
  const threads: ReviewThread[] = [
    thread([root("11", FP_A, "100"), comment("31", bot, "**Verified fixed at `3333333`.**")], { resolved: true, outdated: true }),
    thread([root("12", FP_B, "100"), comment("32", maint, "[wrong] fine as is")]),
    thread([root("13", FP_C, "105")]),
    // A reply by another bot is not the bot's reply.
    thread([comment("40", maint, "rename this"), comment("41", otherBot, "noted")], { outdated: true, location: { path: "pkg/a.go", startLine: 6, endLine: 7 } }),
    thread([comment("42", maint, "this leaks")], { outdated: true, location: { path: "pkg/c.go", startLine: 20, endLine: 20 } }),
    thread([comment("43", author, "todo")], { location: { path: "pkg/d.go", startLine: 1, endLine: 1 } }),
    thread([comment("44", maint, "split this file")], { outdated: true, location: { path: "pkg/e.go" } }),
    thread([comment("45", maint, "general")], { outdated: true }),
  ];
  const events: TimelineEvent[] = [
    { kind: "ready", at: at("10:00") },
    { kind: "review", at: at("10:30"), id: "900", author: bot, state: "COMMENTED" },
    { kind: "commit", at: at("11:00"), sha: H(3) },
    { kind: "draft", at: at("13:00") },
    { kind: "ready", at: at("14:00") },
    { kind: "review", at: at("15:00"), id: "901", author: bot, state: "COMMENTED" },
    { kind: "force-push", at: at("15:45"), sha: H(5) },
    { kind: "review-requested", at: at("15:50"), reviewer: "User" },
    { kind: "labeled", at: at("16:00"), label: "review/human" },
    { kind: "review", at: at("16:30"), id: "902", author, state: "COMMENTED" },
    { kind: "review", at: at("17:00"), id: "903", author: maint, state: "CHANGES_REQUESTED" },
    { kind: "review", at: at("18:00"), id: "904", author: maint, state: "APPROVED" },
    { kind: "merged", at: at("19:00") },
    { kind: "closed", at: at("19:00") },
  ];
  const timeline: PullTimeline = { author: "author", state: "merged", createdAt: at("09:00"), isDraft: false, mergedAt: at("19:00"), closedAt: at("19:00"), events: events.reverse() };
  const outcomes = deriveOutcomes({ botId: BOT, prAuthor: "author", records, threads });
  return { repo: "o/r", prNumber: 7, toolVersion: "0.0.0", generatedAt: at("20:00"), records, outcomes, threads, timeline };
}

test("the record is valid, carries the envelope, and stores no login (O-4)", () => {
  const m = prMetrics(fixture());
  assert.ok(Value.Check(PrMetrics, m), JSON.stringify([...Value.Errors(PrMetrics, m)].slice(0, 3)));
  assert.deepEqual([m.tool, m.kind, m.repo, m.prNumber, m.state], ["review-bot", "pr-metrics", "o/r", 7, "merged"]);
  assert.doesNotMatch(JSON.stringify(m), /maint|author"|review-bot\[bot\]|dependabot/);
});

test("bot runs: published, skipped, failed, quiet; rounds count only reviews a record lists", () => {
  const m = prMetrics(fixture());
  assert.deepEqual(m.runs, { total: 6, published: 3, skipped: 1, failed: 1, quiet: 1 });
  assert.equal(m.rounds, 2);
});

test("cost: summed over runs; an ACP step without usage makes it incomplete and not billed, never a measured 0", () => {
  const m = prMetrics(fixture());
  assert.deepEqual(m.cost, { usd: 0.85, usdCompleteStepsOnly: 0.85, stepsWithIncompleteUsage: 1, complete: false, billed: false });
  assert.deepEqual(m.servedModels, ["acp/bob", "openrouter/x"]);
  assert.deepEqual(m.methodSkillHashes, ["m1"]);
  const f = fixture();
  f.records = f.records.filter((r) => r.run.runId !== "100");
  assert.deepEqual(prMetrics(f).cost, { usd: 0.35, usdCompleteStepsOnly: 0.35, stepsWithIncompleteUsage: 0, complete: true, billed: true });
  f.records = f.records.filter((r) => r.run.steps.length === 0);
  assert.equal(prMetrics(f).cost.billed, false, "no step at all is not a billed cost");
});

test("bot comments by tag and the bot's own replies; Important findings and how many were fixed", () => {
  const m = prMetrics(fixture());
  assert.deepEqual(m.botComments, { findings: { important: 1, nit: 2, preExisting: 0 }, replies: 1 });
  assert.deepEqual(m.important, { published: 1, fixed: 1 });
});

test("rejected by people, each category apart; unlabelled; still open", () => {
  const m = prMetrics(fixture());
  assert.deepEqual(m.rejectedByPeople, { wrong: 1, intentional: 0, notWorthIt: 0 });
  assert.equal(m.unlabelled, 0);
  assert.equal(m.open, 1);
  const f = fixture();
  f.threads = f.threads.map((t, i) => (i === 1 ? thread([root("12", FP_B, "100"), comment("32", maint, "ok")], { resolved: true }) : t));
  f.outcomes = deriveOutcomes({ botId: BOT, prAuthor: "author", records: f.records, threads: f.threads });
  assert.equal(prMetrics(f).unlabelled, 1);
});

test("human threads and those that led to a change; missed findings, with the bot's dropped findings marked", () => {
  const m = prMetrics(fixture());
  assert.deepEqual(m.humanThreads, { total: 5, changed: 4 });
  // pkg/a.go:6-7 is within 3 lines of the published finding at :4; pkg/c.go:20 is near a refuted one;
  // the file-level comment on pkg/e.go has no finding in the file; the thread without a file is not matched.
  assert.deepEqual(m.missed, {
    count: 2,
    droppedNearby: 1,
    locations: [
      { path: "pkg/c.go", startLine: 20, endLine: 20, droppedNearby: true },
      { path: "pkg/e.go", droppedNearby: false },
    ],
  });
});

test("timings: draft time left out; the label wins over an earlier review request; the author's own review is not a human review", () => {
  const t = prMetrics(fixture()).timings;
  assert.deepEqual(t, {
    readyAt: at("10:00"),
    firstBotReviewAt: at("10:30"),
    humanRequestAt: at("16:00"),
    humanRequestBy: "label",
    endedAt: at("19:00"),
    timeToFirstBotReviewMs: 30 * MIN,
    botPhaseMs: 4.5 * HOUR,
    timeToHumanRequestMs: 5 * HOUR,
    // 10:30 → commit at 11:00; 15:00 → force push at 15:45.
    authorTurnaroundMs: [30 * MIN, 45 * MIN],
    humanReviewMs: 3 * HOUR,
    timeToFirstHumanReviewMs: 1 * HOUR,
    backToAuthor: 1,
    totalMs: 8 * HOUR,
  });
});

test("timings: without the label nothing hands the PR to people, review requests included (Q-18); a run record of a new head is a push", () => {
  const f = fixture();
  f.timeline.events = f.timeline.events.filter((e) => e.kind !== "labeled" && e.kind !== "commit" && e.kind !== "review-requested");
  f.timeline.events.push({ kind: "review-requested", at: at("15:20"), reviewer: "Bot" }, { kind: "review-requested", at: at("15:30"), reviewer: "Team" });
  const t = prMetrics(f).timings;
  assert.equal(t.humanRequestAt, undefined);
  assert.equal(t.humanRequestBy, undefined);
  assert.equal(t.botPhaseMs, undefined);
  assert.equal(t.humanReviewMs, undefined);
  // No commit event: run 101 first saw a new head at 11:05.
  assert.deepEqual(t.authorTurnaroundMs, [35 * MIN, 45 * MIN]);
});

test("timings: closed without merge ends at the close with no human-review time; an open draft has no ready time", () => {
  const f = fixture();
  const { mergedAt: _merged, ...rest } = f.timeline;
  f.timeline = { ...rest, state: "closed", closedAt: at("18:30"), events: f.timeline.events.filter((e) => e.kind !== "merged" && e.kind !== "closed") };
  const t = prMetrics(f).timings;
  assert.equal(t.endedAt, at("18:30"));
  assert.equal(t.humanReviewMs, undefined);
  assert.equal(t.totalMs, 7.5 * HOUR);

  const draft: PullTimeline = { author: "author", state: "open", createdAt: at("09:00"), isDraft: true, events: [] };
  const d = prMetrics({ ...fixture(), timeline: draft });
  assert.equal(d.state, "open");
  assert.equal(d.timings.readyAt, undefined);
  assert.equal(d.timings.totalMs, undefined);

  // Not opened as draft: ready when created.
  const plain: PullTimeline = { author: "author", state: "open", createdAt: at("09:00"), isDraft: false, events: [{ kind: "review", at: at("09:20"), id: "900", author: bot, state: "COMMENTED" }] };
  assert.equal(prMetrics({ ...fixture(), timeline: plain }).timings.timeToFirstBotReviewMs, 20 * MIN);
});

// ---- R-10 step 3: shadow outcomes -------------------------------------------------

function verdict(head: string, eligible: boolean): NonNullable<RunRecord["run"]["autoMerge"]> {
  return {
    headSha: head,
    eligible,
    ...(eligible ? { rule: { id: "docs", level: "repository" as const, source: ".review/automerge.yaml", mode: "shadow" as const } } : {}),
    blockers: eligible ? [] : ["1 Important finding published"],
    rules: [{ id: "docs", level: "repository", source: ".review/automerge.yaml", mode: "shadow", eligible: true, failed: [] }],
    guards: { checked: 0, matched: [] },
    errors: [],
  };
}

function shadowInput(over: { events?: TimelineEvent[]; threads?: ReviewThread[]; records?: RunRecord[]; state?: PullTimeline["state"] } = {}): PrMetricsInput {
  const first = record({ runId: "r1", head: H(2), startedAt: at("10:00") });
  first.run.autoMerge = verdict(H(2), false);
  const second = record({ runId: "r2", head: H(3), startedAt: at("11:00") });
  second.run.autoMerge = verdict(H(3), true);
  const plain = record({ runId: "r0", head: H(2), startedAt: at("09:00") });
  return {
    repo: "o/r",
    prNumber: 7,
    toolVersion: "0.0.0",
    generatedAt: at("20:00"),
    records: over.records ?? [plain, second, first],
    outcomes: [],
    threads: over.threads ?? [],
    timeline: { author: author.login, state: over.state ?? "merged", createdAt: at("08:00"), isDraft: false, mergedAt: at("19:00"), events: over.events ?? [{ kind: "merged", at: at("19:00") }] },
  };
}

test("R-10 shadow: the first eligible verdict, and a clean PR when nothing followed it", () => {
  const m = prMetrics(shadowInput({ events: [{ kind: "review", at: at("10:30"), id: "9", author: maint, state: "CHANGES_REQUESTED" }, { kind: "merged", at: at("19:00") }] }));
  assert.ok(Value.Check(PrMetrics, m), JSON.stringify([...Value.Errors(PrMetrics, m)].slice(0, 3)));
  assert.deepEqual(m.autoMerge, {
    verdicts: 2,
    eligible: 1,
    wouldHaveMerged: true,
    first: { at: "2026-11-20T11:00:00.000Z", headSha: H(3), rule: "docs", level: "repository", mode: "shadow" },
    followed: { changesRequested: 0, peopleThreads: 0, pushes: 0, reverted: false },
    clean: true,
  });
});

test("R-10 shadow: change requests, people's threads, pushes and a revert after the verdict are each counted; before it they are not", () => {
  const events: TimelineEvent[] = [
    { kind: "review", at: at("12:00"), id: "10", author: maint, state: "CHANGES_REQUESTED" },
    // The author's own and a bot's change requests do not count.
    { kind: "review", at: at("12:05"), id: "11", author, state: "CHANGES_REQUESTED" },
    { kind: "review", at: at("12:06"), id: "12", author: otherBot, state: "CHANGES_REQUESTED" },
    { kind: "commit", at: at("13:00"), sha: H(4) },
    { kind: "merged", at: at("19:00") },
    { kind: "reverted", at: at("21:00"), by: 9 },
  ];
  const threads = [thread([comment("50", maint, "This breaks the docs build", at("12:30"))]), thread([comment("51", maint, "Earlier", at("10:45"))]), thread([comment("52", otherBot, "lint", at("12:40"))])];
  const m = prMetrics(shadowInput({ events, threads }));
  assert.deepEqual(m.autoMerge!.followed, { changesRequested: 1, peopleThreads: 1, pushes: 1, reverted: true });
  assert.equal(m.autoMerge!.clean, false);
  // A revert event dated before the verdict is not "followed" (Q-77).
  const early = prMetrics(shadowInput({ events: [{ kind: "reverted", at: at("10:30"), by: 9 }, { kind: "merged", at: at("19:00") }] }));
  assert.equal(early.autoMerge!.followed!.reverted, false);
  assert.equal(early.autoMerge!.clean, true);
});

test("R-10 shadow: no verdict, no field; verdicts never eligible, no first", () => {
  const plain = shadowInput({ records: [record({ runId: "r0", head: H(2), startedAt: at("09:00") })] });
  assert.equal(prMetrics(plain).autoMerge, undefined);
  const never = record({ runId: "r1", head: H(2), startedAt: at("10:00") });
  never.run.autoMerge = verdict(H(2), false);
  assert.deepEqual(prMetrics(shadowInput({ records: [never] })).autoMerge, { verdicts: 1, eligible: 0, wouldHaveMerged: false });
});
