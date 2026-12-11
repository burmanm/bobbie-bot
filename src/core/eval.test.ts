/**
 * The offline eval's pure half (R-3 step 5, E-2, E-3, E-4): the manifest
 * checks, the mechanical match, E-3's four numbers, the variant diff and the
 * inert report (H-51).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { corpusProblems, type EvalCase, type EvalCorpus } from "./eval-corpus.ts";
import { buildEvalReport, EvalReport, type EvalFinding, evalRunFromRecord, type EvalRun, findingHits, renderEvalMarkdown, scoreRun } from "./eval.ts";
import { assertInert, assertNoCommandLines } from "./markdown-testing.ts";
import { RUN_RECORD_SCHEMA_VERSION, RUN_RECORD_TOOL, type RunRecord, type StepRecord } from "./run-record.ts";
import { finding } from "./test-fixtures.ts";

const FP = (c: string) => c.repeat(64);

const bad: EvalCase = {
  id: "bad-1",
  kind: "known-bad",
  source: { fixture: "prs/bad-1" },
  expected: [
    { id: "nil-map", path: "pkg/a.go", startLine: 10, endLine: 12, tag: "important", description: "Nil map write." },
    { id: "doc", path: "pkg/a.go", startLine: 30, tag: "nit", description: "Wrong comment." },
  ],
};
const bad2: EvalCase = {
  id: "bad-2",
  kind: "known-bad",
  source: { repo: "o/r", number: 5, baseSha: "a".repeat(40), headSha: "b".repeat(40) },
  expected: [{ id: "race", path: "pkg/b.go", startLine: 7, tag: "important", description: "Data race." }],
};
const clean: EvalCase = { id: "clean-1", kind: "known-clean", source: { fixture: "prs/clean-1" } };

const corpus: EvalCorpus = { schemaVersion: 1, name: "unit", cases: [bad, bad2, clean] };

function f(fp: string, path: string, line: number, tag: EvalFinding["tag"] = "important", title = "A finding", end = line): EvalFinding {
  return { fingerprint: fp, tag, title, locations: [{ path, startLine: line, endLine: end }] };
}

function run(variant: string, caseId: string, n: number, published: EvalFinding[], over: Partial<EvalRun> = {}): EvalRun {
  return {
    variant,
    caseId,
    run: n,
    runId: `eval-${caseId}-${n}`,
    status: "reviewed",
    published,
    costUsd: 0.1,
    costComplete: true,
    wallMs: 1000,
    servedModels: ["m/1"],
    recordedAt: "2026-12-01T10:00:00.000Z",
    ...over,
  };
}

// ---- manifest ------------------------------------------------------------------

test("a valid manifest has no problems", () => {
  assert.deepEqual(corpusProblems(corpus), []);
});

test("the manifest's schema and cross checks find each mistake (E-2)", () => {
  const problemsOf = (over: Partial<EvalCase>, cases: EvalCase[] = []): string[] =>
    corpusProblems({ schemaVersion: 1, name: "unit", cases: [{ ...clean, ...over }, ...cases] });
  assert.match(problemsOf({ kind: "known-bad" }).join(), /known-bad case needs at least one expected issue/);
  assert.match(problemsOf({ expected: bad2.expected! }).join(), /known-clean case has no expected issues/);
  assert.match(problemsOf({}, [clean]).join(), /duplicate case id clean-1/);
  assert.match(problemsOf({ source: { fixture: "/abs/dir" } }).join(), /relative to the manifest/);
  assert.match(problemsOf({ id: "Upper Case" }).join(), /\/cases\/0\/id/);
  assert.match(problemsOf({ splits: [] }).join(), /\/cases\/0\/splits/);
  assert.match(problemsOf({ extra: 1 } as never).join(), /\/cases\/0/);
  assert.match(problemsOf({ source: { repo: "o/r", number: 1, baseSha: "abc", headSha: "b".repeat(40) } as never }).join(), /\/cases\/0\/source/);
  const withIssues = (expected: NonNullable<EvalCase["expected"]>, labels: EvalCase["labels"] = []) =>
    corpusProblems({ schemaVersion: 1, name: "unit", cases: [{ ...bad, expected, labels }] }).join();
  const issue = bad.expected![0]!;
  assert.match(withIssues([issue, issue]), /duplicate issue id nil-map/);
  assert.match(withIssues([{ ...issue, path: "../etc/passwd" }]), /without \. or \.\. segments/);
  assert.match(withIssues([{ ...issue, startLine: 9, endLine: 3 }]), /before startLine/);
  assert.match(withIssues([issue], [{ fingerprint: FP("a"), verdict: "matches" }]), /names the expected issue/);
  assert.match(withIssues([issue], [{ fingerprint: FP("a"), verdict: "matches", expected: "nope" }]), /no expected issue nope/);
  assert.match(withIssues([issue], [{ fingerprint: FP("a"), verdict: "wrong", expected: "nil-map" }]), /only matches and not-a-match/);
  assert.match(corpusProblems({ schemaVersion: 2, name: "unit", cases: [clean] }).join(), /schemaVersion/);
  assert.match(corpusProblems({ schemaVersion: 1, name: "unit", cases: [] }).join(), /cases/);
});

// ---- matching ------------------------------------------------------------------

test("a hit is a location overlap on the same path, any location, no tolerance (E-3)", () => {
  const e = bad.expected![0]!; // pkg/a.go 10-12
  assert.equal(findingHits(bad, f(FP("1"), "pkg/a.go", 12), e), true);
  assert.equal(findingHits(bad, f(FP("1"), "pkg/a.go", 5, "important", "t", 10), e), true);
  assert.equal(findingHits(bad, f(FP("1"), "pkg/a.go", 13), e), false);
  assert.equal(findingHits(bad, f(FP("1"), "pkg/a.go", 9), e), false);
  assert.equal(findingHits(bad, f(FP("1"), "pkg/b.go", 11), e), false);
  const other: EvalFinding = { fingerprint: FP("1"), tag: "nit", title: "t", locations: [{ path: "pkg/z.go", startLine: 1, endLine: 1 }, { path: "pkg/a.go", startLine: 11, endLine: 11 }] };
  assert.equal(findingHits(bad, other, e), true, "an other instance counts");
  // A one-line issue: endLine defaults to startLine.
  assert.equal(findingHits(bad, f(FP("1"), "pkg/a.go", 30), bad.expected![1]!), true);
  assert.equal(findingHits(bad, f(FP("1"), "pkg/a.go", 31), bad.expected![1]!), false);
});

test("labels override the location test (E-3 verdicts written back)", () => {
  const e = bad.expected![0]!;
  const labelled: EvalCase = {
    ...bad,
    labels: [
      { fingerprint: FP("a"), verdict: "matches", expected: "nil-map" },
      { fingerprint: FP("b"), verdict: "not-a-match", expected: "nil-map" },
      { fingerprint: FP("c"), verdict: "wrong" },
    ],
  };
  assert.equal(findingHits(labelled, f(FP("a"), "pkg/elsewhere.go", 99), e), true);
  assert.equal(findingHits(labelled, f(FP("b"), "pkg/a.go", 11), e), false);
  assert.equal(findingHits(labelled, f(FP("b"), "pkg/a.go", 30), bad.expected![1]!), true, "not-a-match is per issue");
  assert.equal(findingHits(labelled, f(FP("c"), "pkg/a.go", 11), e), false);
  const cleanLabelled: EvalCase = { ...clean, labels: [{ fingerprint: FP("d"), verdict: "correct" }] };
  const s = scoreRun(cleanLabelled, run("v", "clean-1", 1, [f(FP("d"), "x.go", 1), f(FP("e"), "x.go", 2), f(FP("f"), "x.go", 3, "nit")]));
  assert.deepEqual(s.cleanFindings.map((x) => x.fingerprint), [FP("e")], "Important only, and not one labelled correct");
});

test("a run that failed or was skipped hits nothing (E-3)", () => {
  const hitting = [f(FP("1"), "pkg/a.go", 11)];
  for (const status of ["failed", "skipped"] as const) {
    const s = scoreRun(bad, run("v", "bad-1", 1, hitting, { status }));
    assert.deepEqual(s.hits.get("nil-map"), []);
    assert.equal(s.importantHits.size, 0);
  }
  assert.deepEqual(scoreRun(bad, run("v", "bad-1", 1, hitting)).hits.get("nil-map"), [FP("1")]);
});

test("an Important issue hit by Nit findings only is a misjudged severity, not an Important hit (Q-30)", () => {
  const nitOnly = scoreRun(bad, run("v", "bad-1", 1, [f(FP("1"), "pkg/a.go", 11, "nit"), f(FP("2"), "pkg/a.go", 30, "nit")]));
  assert.deepEqual(nitOnly.hits.get("nil-map"), [FP("1")], "still a hit for known-bad hit");
  assert.equal(nitOnly.importantHits.has("nil-map"), false);
  assert.deepEqual(nitOnly.importantAsNit, ["nil-map"], "a Nit issue hit by a Nit is not listed");
  const both = scoreRun(bad, run("v", "bad-1", 1, [f(FP("1"), "pkg/a.go", 11, "nit"), f(FP("3"), "pkg/a.go", 12)]));
  assert.deepEqual(both.importantAsNit, [], "an Important finding there as well is an Important hit");
  assert.equal(both.importantHits.has("nil-map"), true);
  assert.deepEqual(scoreRun(bad, run("v", "bad-1", 1, [f(FP("1"), "pkg/a.go", 11, "nit")], { status: "failed" })).importantAsNit, [], "a failed run hits nothing");
});

// ---- runs from records ---------------------------------------------------------

function record(over: { conclusion?: "success" | "neutral" | "skipped"; partial?: string; deadline?: boolean; incomplete?: boolean } = {}): RunRecord {
  const step: StepRecord = {
    name: "review",
    role: "reviewer",
    configuredModel: "p/m",
    servedModels: ["p/m-2026", "p/m"],
    outcome: "ok",
    usage: { turns: 1, input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.25, costIsBilled: true, wallMs: 5 },
    usageComplete: over.incomplete !== true,
    rejectedCalls: [],
  };
  return {
    tool: RUN_RECORD_TOOL,
    toolVersion: "0.0.0",
    repo: "o/r",
    generatedAt: "2026-12-01T10:00:00.000Z",
    metrics: { findings: 2, published: 1, important: 1, nits: 0, preExisting: 0, costUsd: 0.25, costUsdCompleteStepsOnly: 0.25, stepsWithIncompleteUsage: over.incomplete ? 1 : 0, wallMs: 99 },
    findings: [
      finding({ fingerprint: FP("1"), status: "published", locations: [{ path: "pkg/a.go", startLine: 11, endLine: 11 }] }),
      finding({ fingerprint: FP("2"), status: "refuted", statusReason: "no" }),
    ],
    questions: [],
    needsHuman: [],
    run: {
      schemaVersion: RUN_RECORD_SCHEMA_VERSION,
      prNumber: 1,
      baseSha: "a",
      headSha: "b",
      runId: "r",
      startedAt: "2026-12-01T09:59:00.000Z",
      trigger: "eval",
      scope: "full",
      round: 1,
      versions: { bot: "0", pi: "1", methodSkillHash: "h", knowledgeBaseSha: "a", fingerprintVersion: 1, roles: {} },
      files: [],
      knowledgeFiles: [],
      steps: [step],
      result: {
        checkConclusion: over.conclusion ?? "success",
        summary: "Reviewed b: 1 important.",
        publishedCommentIds: [],
        ...(over.partial === undefined ? {} : { partial: over.partial }),
        ...(over.deadline ? { deadlineReached: true } : {}),
      },
    },
  };
}

test("a run's status, published findings, spend and served models come from its record", () => {
  const ids = { variant: "v", caseId: "bad-1", run: 1, runId: "r", wallMs: 1234.6 };
  const ok = evalRunFromRecord(ids, record());
  assert.equal(ok.status, "reviewed");
  assert.deepEqual(ok.published.map((x) => x.fingerprint), [FP("1")], "only published findings");
  assert.equal(ok.costUsd, 0.25);
  assert.equal(ok.costComplete, true);
  assert.equal(ok.wallMs, 1235);
  assert.deepEqual(ok.servedModels, ["p/m", "p/m-2026"]);
  assert.equal(ok.detail, "Reviewed b: 1 important.");
  assert.equal(evalRunFromRecord(ids, record({ conclusion: "neutral" })).status, "failed");
  assert.equal(evalRunFromRecord(ids, record({ conclusion: "skipped" })).status, "skipped");
  assert.equal(evalRunFromRecord(ids, record({ partial: "run deadline reached" })).status, "failed", "a timed-out run counts as failed");
  assert.equal(evalRunFromRecord(ids, record({ deadline: true })).status, "failed");
  assert.equal(evalRunFromRecord(ids, record({ incomplete: true })).costComplete, false);
  assert.equal(evalRunFromRecord(ids, record(), "base mismatch").status, "failed");
  const none = evalRunFromRecord(ids, undefined, "cannot read pr.json");
  assert.equal(none.status, "failed");
  assert.equal(none.detail, "cannot read pr.json");
  assert.equal(none.costComplete, false, "no record: the spend is unknown");
});

// ---- metrics and diff ----------------------------------------------------------

const cases = [
  { case: bad, repo: "o/a", number: 1 },
  { case: bad2, repo: "o/r", number: 5 },
  { case: clean, repo: "o/c", number: 9 },
];

/** Baseline: bad-1's nil map hit in 2 of 3 runs (once only as a nit), bad-2 missed, nothing on clean. */
const baselineRuns: EvalRun[] = [
  run("base", "bad-1", 1, [f(FP("1"), "pkg/a.go", 11)]),
  run("base", "bad-1", 2, [f(FP("1"), "pkg/a.go", 11, "nit")], { costUsd: 0.3 }),
  run("base", "bad-1", 3, [], { status: "failed", detail: "timeout", costComplete: false, costUsd: 0.05, wallMs: 9000 }),
  run("base", "bad-2", 1, []),
  run("base", "bad-2", 2, []),
  run("base", "bad-2", 3, []),
  run("base", "clean-1", 1, [f(FP("9"), "c.go", 1, "nit")]),
  run("base", "clean-1", 2, []),
  run("base", "clean-1", 3, []),
];
/** Candidate: bad-1 no longer hit, bad-2 newly hit in 1 of 3, two Important findings on clean, the nit moved. */
const candidateRuns: EvalRun[] = [
  run("cand", "bad-1", 1, [f(FP("5"), "pkg/a.go", 40)]),
  run("cand", "bad-1", 2, []),
  run("cand", "bad-1", 3, []),
  run("cand", "bad-2", 1, [f(FP("6"), "pkg/b.go", 7)]),
  run("cand", "bad-2", 2, []),
  run("cand", "bad-2", 3, []),
  run("cand", "clean-1", 1, [f(FP("7"), "c.go", 3, "important", "Possible leak"), f(FP("9"), "c.go", 2, "nit")]),
  run("cand", "clean-1", 2, [f(FP("7"), "c.go", 3, "important", "Possible leak")], { recordedAt: "2026-12-02T08:00:00.000Z" }),
  run("cand", "clean-1", 3, [], { status: "skipped" }),
];

const input = {
  corpus,
  toolVersion: "0.0.0",
  cases,
  runsPerCase: 3,
  variants: [
    { name: "base", scripted: false, runs: baselineRuns },
    { name: "cand", description: "REVIEW.md edit", scripted: false, runs: candidateRuns },
  ],
};

test("from the record: refuted by the verifier, unverified and summary-only published findings (R-4 step 4)", () => {
  const r = record();
  const verdict = (v: "refuted" | "confirmed" | "inconclusive") => ({ verdict: v, reasoning: "read it", evidence: [] });
  r.findings = [
    finding({ fingerprint: FP("1"), status: "published", verdict: verdict("confirmed") }),
    finding({ fingerprint: FP("2"), status: "published", statusReason: "verifier inconclusive: x", verdict: verdict("inconclusive"), postedIn: "summary" }),
    finding({ fingerprint: FP("3"), status: "published", tag: "nit" }),
    finding({ fingerprint: FP("4"), status: "refuted", statusReason: "refuted by verifier: x", verdict: verdict("refuted") }),
    finding({ fingerprint: FP("5"), status: "refuted", statusReason: "evidence not found" }),
  ];
  const e = evalRunFromRecord({ variant: "v", caseId: "bad-1", run: 1, runId: "r", wallMs: 1 }, r);
  assert.deepEqual(
    e.published.map((x) => [x.fingerprint[0], x.unverified ?? false, x.summaryOnly ?? false]),
    [
      ["1", false, false],
      ["2", true, true],
      ["3", false, false],
    ],
    "only an Important finding can be unverified",
  );
  assert.deepEqual(e.refuted!.map((x) => x.fingerprint[0]), ["4"], "grounding's refutations are not the verifier's");
});

test("the verifier's effect per variant: refuted, lost to the verifier, unverified, summary only, labelled wrong (R-4 step 4)", () => {
  const labelled: EvalCase = { ...bad, labels: [{ fingerprint: FP("w"), verdict: "wrong" }] };
  const unverified = { ...f(FP("u"), "pkg/z.go", 1), unverified: true as const, summaryOnly: true as const };
  const runs: EvalRun[] = [
    // Run 1: nil-map hit; a refuted finding on doc, which nothing published hit: lost.
    run("v", "bad-1", 1, [f(FP("1"), "pkg/a.go", 11), f(FP("w"), "pkg/q.go", 1)], { refuted: [f(FP("r"), "pkg/a.go", 30)] }),
    // Run 2: the refuted finding is on nil-map, which a published one hit too: not lost.
    run("v", "bad-1", 2, [f(FP("1"), "pkg/a.go", 11), unverified], { refuted: [f(FP("r2"), "pkg/a.go", 10)] }),
    // A failed run counts nothing here.
    run("v", "bad-1", 3, [], { status: "failed", refuted: [f(FP("r3"), "pkg/a.go", 30)] }),
  ];
  const report = buildEvalReport({
    corpus: { name: "unit" },
    toolVersion: "0.0.0",
    cases: [{ case: labelled, repo: "o/r", number: 1 }],
    runsPerCase: 3,
    variants: [{ name: "v", scripted: false, runs }],
  });
  assert.deepEqual([...Value.Errors(EvalReport, report)].map((x) => x.message), []);
  const m = report.variants[0]!.metrics;
  assert.deepEqual(m.verifier, { refuted: 2, lostToVerifier: 1, unverified: 1, summaryOnly: 1 });
  assert.deepEqual(m.labelledWrong, { hit: 1, of: 4, share: 0.25 });
  assert.deepEqual(report.variants[0]!.cases[0]!.runs.map((x) => x.lostToVerifier), [["doc"], [], []]);
  const md = renderEvalMarkdown(report);
  assert.match(md, /## Verifier\n\n.*\n\n\| Variant \| Refuted \| Lost to the verifier \| Unverified \| Summary only \| Labelled wrong \|\n\| --- \|/);
  assert.match(md, /\| `v` \| 2 \| 1 \| 1 \| 1 \| 25% \(1 of 4\) \|/);
  assert.match(md, /\| 1 \(lost `doc`\) \|/);
});

test("E-3's four numbers per variant", () => {
  const r = buildEvalReport(input);
  assert.ok(Value.Check(EvalReport, r), [...Value.Errors(EvalReport, r)].map((e) => `${e.instancePath}: ${e.message}`).join("\n"));
  const [base, cand] = r.variants;
  // Known-bad hit: case-runs with any expected issue hit. Base: bad-1 runs 1 and 2 of six known-bad case-runs.
  assert.deepEqual(base!.metrics.knownBadHit, { hit: 2, of: 6, share: 0.333333 });
  // Important hit: Important issue-runs hit by an Important finding. bad-1 run 1 only (run 2 is a nit).
  assert.deepEqual(base!.metrics.importantHit, { hit: 1, of: 6, share: 0.166667 });
  // Important as Nit (Q-30): bad-1 run 2, the same Important issue-runs as the denominator.
  assert.deepEqual(base!.metrics.importantAsNit, { hit: 1, of: 6, share: 0.166667 });
  assert.deepEqual(base!.metrics.findingsOnKnownClean, { findings: 0, perReplay: 0, cases: 0, of: 1 });
  assert.deepEqual(base!.metrics.runs, { total: 9, reviewed: 8, skipped: 0, failed: 1 });
  // Cost: every run, failed ones included; p95 nearest rank; the failed run's spend is a lower bound.
  assert.equal(base!.metrics.cost.spendUsd.mean, 0.116667);
  assert.equal(base!.metrics.cost.spendUsd.p95, 0.3);
  assert.deepEqual(base!.metrics.cost.wallMs, { mean: 1888.888889, p95: 9000 });
  assert.equal(base!.metrics.cost.incompleteRuns, 1);
  assert.deepEqual(cand!.metrics.knownBadHit, { hit: 1, of: 6, share: 0.166667 });
  assert.deepEqual(cand!.metrics.importantHit, { hit: 1, of: 6, share: 0.166667 });
  assert.deepEqual(cand!.metrics.importantAsNit, { hit: 0, of: 6, share: 0 });
  assert.deepEqual(cand!.metrics.findingsOnKnownClean, { findings: 2, perReplay: 0.666667, cases: 1, of: 1 });
  assert.deepEqual(cand!.metrics.runs, { total: 9, reviewed: 8, skipped: 1, failed: 0 });

  const nilMap = base!.cases[0]!.expected[0]!;
  assert.deepEqual([nilMap.hitRuns, nilMap.importantHitRuns, nilMap.importantAsNitRuns], [2, 1, 1], "2 of 3 runs, 1 as Important, 1 as a Nit only");
  assert.deepEqual(base!.cases[0]!.runs.map((x) => x.importantAsNit), [[], ["nil-map"], []]);
  assert.deepEqual(base!.cases[0]!.findings.map((x) => [x.fingerprint, x.runs, x.hits]), [[FP("1"), 2, ["nil-map"]]]);
  assert.equal(r.generatedAt, "2026-12-02T08:00:00.000Z", "the newest record, not a clock");
  assert.equal(r.repo, "o/a,o/c,o/r");
  assert.deepEqual(r.corpus, { name: "unit", cases: 3, knownBad: 2, knownClean: 1, inBothSplits: 3 });
});

test("the diff lists newly hit, no longer hit, and new findings on known-clean (E-4, E-5)", () => {
  const d = buildEvalReport(input).diffs;
  assert.equal(d.length, 1);
  const diff = d[0]!;
  assert.equal(diff.baseline, "base");
  assert.equal(diff.candidate, "cand");
  assert.deepEqual(
    diff.noLongerHit.map((i) => [i.caseId, i.issueId, i.baseline.hitRuns, i.candidate.hitRuns]),
    [["bad-1", "nil-map", 2, 0]],
  );
  assert.deepEqual(
    diff.newlyHit.map((i) => [i.caseId, i.issueId, i.baseline.hitRuns, i.candidate.hitRuns, i.candidate.runs]),
    [["bad-2", "race", 0, 1, 3]],
  );
  assert.deepEqual(diff.newOnKnownClean.map((x) => [x.caseId, x.fingerprint, x.runs, x.of]), [["clean-1", FP("7"), 2, 2]]);
  assert.deepEqual(diff.goneOnKnownClean, []);
  assert.deepEqual(diff.appeared.map((x) => x.fingerprint).sort(), [FP("5"), FP("6"), FP("7")]);
  assert.deepEqual(diff.disappeared.map((x) => x.fingerprint), [FP("1")]);
  assert.deepEqual(diff.moved.map((x) => [x.fingerprint, x.from?.startLine, x.anchor.startLine]), [[FP("9"), 1, 2]]);

  // The same comparison the other way round swaps the lists.
  const back = buildEvalReport({ ...input, baseline: "cand" }).diffs[0]!;
  assert.equal(back.candidate, "base");
  assert.deepEqual(back.newlyHit.map((i) => i.issueId), ["nil-map"]);
  assert.deepEqual(back.noLongerHit.map((i) => i.issueId), ["race"]);
  assert.deepEqual(back.goneOnKnownClean.map((x) => x.fingerprint), [FP("7")]);
});

test("hit in fewer or more runs, by share of runs", () => {
  const two = (variant: string, hits: number): EvalRun[] =>
    [1, 2, 3].map((n) => run(variant, "bad-2", n, n <= hits ? [f(FP("6"), "pkg/b.go", 7)] : []));
  const r = buildEvalReport({
    corpus,
    toolVersion: "0",
    cases: [cases[1]!],
    runsPerCase: 3,
    variants: [
      { name: "a", scripted: false, runs: two("a", 3) },
      { name: "b", scripted: false, runs: two("b", 1) },
      { name: "c", scripted: false, runs: two("c", 3) },
    ],
  });
  assert.equal(r.diffs.length, 2);
  assert.deepEqual(r.diffs[0]!.hitInFewerRuns.map((i) => [i.baseline.hitRuns, i.candidate.hitRuns]), [[3, 1]]);
  assert.deepEqual([r.diffs[1]!.hitInFewerRuns, r.diffs[1]!.hitInMoreRuns, r.diffs[1]!.noLongerHit, r.diffs[1]!.newlyHit], [[], [], [], []]);
});

test("the same runs give the same bytes", () => {
  const shuffled = { ...input, variants: input.variants.map((v) => ({ ...v, runs: [...v.runs].reverse() })) };
  assert.equal(JSON.stringify(buildEvalReport(shuffled)), JSON.stringify(buildEvalReport(input)));
  assert.equal(renderEvalMarkdown(buildEvalReport(shuffled)), renderEvalMarkdown(buildEvalReport(input)));
});

test("the Markdown states the definitions, the scripted model and the shared splits", () => {
  const md = renderEvalMarkdown(buildEvalReport({ ...input, variants: [{ ...input.variants[0]!, scripted: true }, input.variants[1]!] }));
  assert.match(md, /^# review-bot eval: `unit`\n/);
  assert.match(md, /3 of 3 case\(s\) are in both tune and held-out/);
  assert.match(md, /Replayed with the scripted model: `base`\. These runs check the harness, never review quality \(E-4\)\./);
  assert.match(md, /\| `base` \| 33% \(2 of 6\) \| 17% \(1 of 6\) \| 17% \(1 of 6\) \| 0 per replay \(0 in all, 0 of 1 cases\) \| ≥0\.117 USD \/ ≥0\.300 USD \| 2s \/ 9s \| 1 \/ 0 of 9 \|/);
  assert.match(md, /### No longer hit\n\n- `bad-1`, issue `nil-map` \(important\): hit in 2 of 3 runs before, 0 of 3 now\n/);
  assert.match(md, /### Newly hit\n\n- `bad-2`, issue `race` \(important\): hit in 0 of 3 runs before, 1 of 3 now\n/);
  assert.match(md, /### New findings on known-clean\n\n- `clean-1`: important at `c\.go:3`, `Possible leak`, in 2 of 2 runs/);
  assert.match(md, /\| `nil-map` \| important \| `pkg\/a\.go:10-12` \| `Nil map write\.` \| 2 of 3, Important 1, as Nit 1 \| 0 of 3, Important 0 \|/);
  assert.match(md, /Important as Nit counts those hit by Nit findings only, a misjudged severity \(Q-30\)/);
  assert.match(md, /\| `base` \| `bad-1` \| 2 \| reviewed \| 1 \| 0 \| 1 of 2 \(as Nit `nil-map`\) \|/);
});

test("hostile text from the model, the PR or the manifest renders inert (H-51)", () => {
  const hostile =
    "[x](https://evil.example/a) <img src=x onerror=alert(1)> www.evil.example @admin other/repo#1 $x$ \\* ~~~ ``` | a | b |\n/approve\n@dependabot merge\n| --- | --- |";
  const hostileCase: EvalCase = { ...bad, expected: [{ ...bad.expected![0]!, description: hostile, path: "pkg/a|b.go" }] };
  const hostileClean: EvalCase = { ...clean };
  const r = buildEvalReport({
    corpus: { name: "unit" },
    toolVersion: "0",
    cases: [
      { case: hostileCase, repo: hostile, number: 1 },
      { case: hostileClean, repo: "o/c", number: 2 },
    ],
    runsPerCase: 1,
    variants: [
      { name: "a", description: hostile, scripted: false, runs: [run("a", "bad-1", 1, [f(FP("1"), "pkg/a|b.go", 11, "important", hostile)], { servedModels: [hostile], detail: hostile }), run("a", "clean-1", 1, [])] },
      { name: "b", scripted: false, runs: [run("b", "bad-1", 1, []), run("b", "clean-1", 1, [f(FP("2"), `${"`".repeat(5)}x.go`, 1, "important", hostile)])] },
    ],
  });
  const md = renderEvalMarkdown(r);
  assertNoCommandLines(md);
  const ours = /^\| ---(?: \| ---)* \|$/;
  assertInert(md.split("\n").filter((l) => !ours.test(l)).join("\n"));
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
});
