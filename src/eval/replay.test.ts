/**
 * The replay harness (R-3 step 5, E-4) on the fixture corpus with pi's
 * scripted provider: no network, no key (AGENTS.md). The scripted model
 * proves the harness, not review quality (E-4).
 */
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import { Value } from "typebox/value";
import { buildEvalReport, type EvalCase, RunRecord } from "../core/index.ts";
import { PI_REVIEW_DIR } from "../pipeline/method.ts";
import { FixturePrReader, type PrComment, type PrReader } from "../platform/index.ts";
import { CapturingPlatform } from "./capturing-platform.ts";
import { readCorpus } from "./corpus.ts";
import { type CaseSource, ReplayError, type ReplayOptions, replayCorpus } from "./replay.ts";
import { parseVariants, readVariants, type Variant } from "./variants.ts";

const CORPUS = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "corpus");
const work = realpathSync(mkdtempSync(join(tmpdir(), "review-bot-eval-")));
after(() => rmSync(work, { recursive: true, force: true }));

const loaded = readCorpus(join(CORPUS, "corpus.json"));
const variants = readVariants(join(CORPUS, "variants.json"));
const fixed = () => new Date("2026-12-01T12:00:00.000Z");
const ticks = () => {
  let t = 0;
  return () => (t += 500);
};

function options(over: Partial<ReplayOptions> = {}): ReplayOptions {
  return {
    corpusDir: loaded.dir,
    cases: loaded.corpus.cases,
    variants,
    runsPerCase: 2,
    runsDir: join(work, "runs"),
    outDir: mkdtempSync(join(work, "out-")),
    now: fixed,
    clock: ticks(),
    ...over,
  };
}

async function report(o: ReplayOptions) {
  const replay = await replayCorpus(o);
  return { replay, report: buildEvalReport({ corpus: loaded.corpus, toolVersion: "0.0.0", cases: replay.cases, runsPerCase: o.runsPerCase, variants: replay.variants }) };
}

describe("the fixture corpus replayed with the scripted model", async () => {
  const o = options();
  const { replay, report: r } = await report(o);
  const [baseline, candidate] = r.variants;

  test("every run is reviewed, through the real pipeline", () => {
    assert.deepEqual(replay.cases.map((c) => [c.case.id, c.repo, c.number]), [
      ["store-reset", "example/widget", 42],
      ["cache-ttl", "example/cache", 7],
      ["greet-clean", "example/greet", 3],
    ]);
    for (const v of replay.variants) {
      assert.equal(v.scripted, true);
      assert.equal(v.runs.length, 6);
      for (const run of v.runs) assert.equal(run.status, "reviewed", `${v.name} ${run.caseId} ${run.run}: ${run.detail}`);
    }
  });

  test("E-3's four numbers for each variant", () => {
    assert.deepEqual(baseline!.metrics.knownBadHit, { hit: 2, of: 4, share: 0.5 });
    assert.deepEqual(baseline!.metrics.importantHit, { hit: 2, of: 4, share: 0.5 });
    assert.deepEqual(baseline!.metrics.findingsOnKnownClean, { findings: 0, perReplay: 0, cases: 0, of: 1 });
    assert.deepEqual(candidate!.metrics.knownBadHit, { hit: 2, of: 4, share: 0.5 });
    assert.deepEqual(candidate!.metrics.importantHit, { hit: 2, of: 4, share: 0.5 });
    assert.deepEqual(candidate!.metrics.findingsOnKnownClean, { findings: 2, perReplay: 1, cases: 1, of: 1 });
    for (const v of [baseline!, candidate!]) {
      // The scripted provider reports usage, so spend is known (and here 0); wall time is the harness's clock.
      assert.equal(v.metrics.cost.incompleteRuns, 0);
      assert.equal(typeof v.metrics.cost.spendUsd.mean, "number");
      assert.deepEqual(v.metrics.cost.wallMs, { mean: 500, p95: 500 });
      assert.deepEqual(v.metrics.runs, { total: 6, reviewed: 6, skipped: 0, failed: 0 });
    }
  });

  test("two variants give newly hit and no longer hit", () => {
    const d = r.diffs[0]!;
    assert.equal(d.baseline, "baseline");
    assert.equal(d.candidate, "candidate");
    assert.deepEqual(d.noLongerHit.map((i) => [i.caseId, i.issueId, `${i.baseline.hitRuns}/${i.baseline.runs}`, `${i.candidate.hitRuns}/${i.candidate.runs}`]), [
      ["store-reset", "put-nil-map", "2/2", "0/2"],
    ]);
    assert.deepEqual(d.newlyHit.map((i) => [i.caseId, i.issueId, `${i.baseline.hitRuns}/${i.baseline.runs}`, `${i.candidate.hitRuns}/${i.candidate.runs}`]), [
      ["cache-ttl", "expiry-inverted", "0/2", "2/2"],
    ]);
    assert.deepEqual(d.newOnKnownClean.map((f) => [f.caseId, f.tag, f.anchor.path, f.anchor.startLine, f.runs]), [["greet-clean", "important", "pkg/greet/greet.go", 10, 2]]);
    assert.deepEqual(d.appeared.map((f) => f.caseId), ["store-reset", "cache-ttl", "greet-clean"]);
    assert.deepEqual(d.disappeared.map((f) => [f.caseId, f.title]), [["store-reset", "Put after Reset panics on a nil map"]]);
  });

  test("each run leaves the captured review in GitHub payload shape and its run record; nothing is posted", () => {
    const dir = join(o.outDir, "baseline", "store-reset");
    const review = JSON.parse(readFileSync(join(dir, "run-1.review.json"), "utf8"));
    assert.equal(review.dry_run, true);
    assert.equal(review.repo, "example/widget");
    assert.equal(review.review.event, "COMMENT");
    assert.deepEqual(review.review.comments.map((c: { path: string; line: number }) => [c.path, c.line]), [["pkg/store/store.go", 31]]);
    assert.equal(review.check_run.status, "completed");
    const record = JSON.parse(readFileSync(join(dir, "run-1.record.json"), "utf8"));
    assert.deepEqual([...Value.Errors(RunRecord, record)].map((e) => e.message), []);
    assert.equal(record.run.trigger, "eval");
    assert.equal(record.run.runId, "eval-1-store-reset-1");
    assert.ok(existsSync(join(o.outDir, "candidate", "greet-clean", "run-2.review.json")));
  });
});

test("replaying twice gives identical output", async () => {
  const a = await report(options({ runsPerCase: 1 }));
  const b = await report(options({ runsPerCase: 1 }));
  assert.equal(JSON.stringify(b.report), JSON.stringify(a.report));
  assert.deepEqual(b.replay, a.replay);
});

test("a run that fails counts as nothing hit, and the others go on (E-3)", async () => {
  const source = (c: EvalCase): CaseSource => {
    const fixture = new FixturePrReader(join(CORPUS, "prs", c.id));
    if (c.id !== "store-reset") return { reader: fixture, snapshots: fixture.snapshots() };
    const broken: PrReader = { kind: "broken", getPullRequest: () => Promise.reject(new Error("GitHub is down")), getDiff: () => fixture.getDiff(), listComments: () => fixture.listComments() };
    return { reader: broken, snapshots: fixture.snapshots() };
  };
  const { report: r } = await report(options({ runsPerCase: 1, variants: [variants[0]!], source }));
  const store = r.variants[0]!.cases[0]!;
  assert.equal(store.runs[0]!.status, "failed");
  assert.match(store.runs[0]!.detail ?? "", /GitHub is down/);
  assert.equal(store.expected[0]!.hitRuns, 0);
  assert.deepEqual(r.variants[0]!.metrics.knownBadHit, { hit: 0, of: 2, share: 0 });
  assert.deepEqual(r.variants[0]!.metrics.runs, { total: 3, reviewed: 2, skipped: 0, failed: 1 });
});

test("a PR snapshot that is not the manifest's fails before any model call", async () => {
  const fixture = new FixturePrReader(join(CORPUS, "prs", "store-reset"));
  const prCase: EvalCase = {
    id: "store-reset",
    kind: "known-bad",
    source: { repo: "example/widget", number: 42, baseSha: "0".repeat(40), headSha: "1".repeat(40) },
    expected: loaded.corpus.cases[0]!.expected!,
  };
  let reads = 0;
  const source = (): CaseSource => ({
    reader: { kind: "pr", getPullRequest: () => (reads++, fixture.getPullRequest()), getDiff: () => fixture.getDiff(), listComments: async () => [] },
    snapshots: fixture.snapshots(),
    check: () => "base mismatch: the manifest names 000000000000",
  });
  const replay = await replayCorpus(options({ runsPerCase: 1, cases: [prCase], variants: [variants[0]!], source }));
  const run = replay.variants[0]!.runs[0]!;
  assert.equal(run.status, "failed");
  assert.equal(run.detail, "base mismatch: the manifest names 000000000000");
  assert.equal(reads, 1, "only the PR was read");
  assert.deepEqual(replay.cases[0], { case: prCase, repo: "example/widget", number: 42 });
});

test("a method version is a variant input: its hash is in every record (E-4)", async () => {
  const method = join(work, "method");
  for (const f of ["skills/review-method/SKILL.md", "prompts/verify-finding.md", "prompts/recheck-finding.md"]) cpSync(join(PI_REVIEW_DIR, f), join(method, f));
  writeFileSync(join(method, "skills/review-method/SKILL.md"), `${readFileSync(join(method, "skills/review-method/SKILL.md"), "utf8")}\nOne more rule.\n`);
  const edited: Variant = { ...variants[0]!, name: "method-edit", methodDir: method };
  const o = options({ runsPerCase: 1, cases: [loaded.corpus.cases[0]!], variants: [variants[0]!, edited] });
  await replayCorpus(o);
  const hash = (v: string) => JSON.parse(readFileSync(join(o.outDir, v, "store-reset", "run-1.record.json"), "utf8")).run.versions.methodSkillHash as string;
  assert.notEqual(hash("method-edit"), hash("baseline"));
  assert.match(hash("method-edit"), /^[0-9a-f]{64}$/);
});

test("a knowledge version is a variant input, per repository (E-4)", async () => {
  const knowledge = join(work, "knowledge");
  cpSync(join(CORPUS, "prs", "store-reset", "base"), knowledge, { recursive: true, filter: (src) => !src.includes("/pkg") });
  writeFileSync(join(knowledge, "REVIEW.md"), "# Review guidance\n\n## Focus on\n\n1. Nil maps.\n");
  const [v] = parseVariants(JSON.stringify({ variants: [{ name: "kn", scripts: join(CORPUS, "scripts", "baseline"), knowledge: { "example/widget": { dir: knowledge } } }] }), work);
  const o = options({ runsPerCase: 1, cases: loaded.corpus.cases.slice(0, 2), variants: [v!] });
  await replayCorpus(o);
  const files = (c: string) => JSON.parse(readFileSync(join(o.outDir, "kn", c, "run-1.record.json"), "utf8")).run.knowledgeFiles as string[];
  assert.ok(files("store-reset").some((f) => f.includes(knowledge)), files("store-reset").join());
  assert.ok(!files("cache-ttl").some((f) => f.includes(knowledge)), "another repository keeps its base tree's knowledge");
});

test("central rules are a variant input (R-9): two variants differing only in their rules give different contexts, each record naming its commit", async () => {
  const rules = (name: string, text: string, sha: string) => {
    const dir = join(work, name);
    mkdirSync(join(dir, "org"), { recursive: true });
    writeFileSync(join(dir, "org", "REVIEW.md"), text);
    return { dir, ref: `example/rules@${sha.repeat(40)}` };
  };
  const spec = (name: string, r: { dir: string; ref: string }) => ({ name, scripts: join(CORPUS, "scripts", "baseline"), rules: r });
  const [a, b] = parseVariants(
    JSON.stringify({ variants: [spec("rules-a", rules("rules-a", "# Org\n\nRULE A\n", "a")), spec("rules-b", rules("rules-b", "# Org\n\nRULE B\n", "b"))] }),
    work,
  );
  const o = options({ runsPerCase: 1, cases: [loaded.corpus.cases[0]!], variants: [a!, b!] });
  await replayCorpus(o);
  const run = (v: string) => JSON.parse(readFileSync(join(o.outDir, v, "store-reset", "run-1.record.json"), "utf8")).run as { versions: { rules?: { sha: string } }; knowledgeFiles: string[] };
  assert.equal(run("rules-a").versions.rules?.sha, "a".repeat(40));
  assert.equal(run("rules-b").versions.rules?.sha, "b".repeat(40));
  const orgFile = (v: string) => run(v).knowledgeFiles.find((f) => f.startsWith("rules:org/REVIEW.md#sha256="));
  assert.ok(orgFile("rules-a") !== undefined && orgFile("rules-b") !== undefined);
  assert.notEqual(orgFile("rules-a"), orgFile("rules-b"), "a different rule reached the reviewer");
  assert.throws(() => parseVariants(JSON.stringify({ variants: [{ name: "x", scripts: "s", rules: { dir: "r", ref: "example/rules@main" } }] }), work), /rules\/ref/);
});

test("a stopped eval ends with no result", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(replayCorpus(options({ signal: controller.signal })), (e: unknown) => e instanceof ReplayError && /stopped/.test(e.message));
});

test("a broken script stops the eval before any run", async () => {
  const scripts = mkdtempSync(join(work, "scripts-"));
  writeFileSync(join(scripts, "store-reset.json"), "{ not json");
  const o = options({ variants: [{ ...variants[0]!, scripts }] });
  await assert.rejects(replayCorpus(o), /cannot read script/);
  writeFileSync(join(scripts, "store-reset.json"), JSON.stringify({ reviewer: "x" }));
  await assert.rejects(replayCorpus(o), /must map model ids to arrays of turns/);
});

test("the capturing platform hides the bot's own comments and always gives the full diff", async () => {
  const fixture = new FixturePrReader(join(CORPUS, "prs", "store-reset"));
  const comments: PrComment[] = [
    { id: "1", kind: "review-comment", author: { login: "maintainer", type: "User" }, body: "Could the test cover Reset?" },
    { id: "2", kind: "review-comment", author: { login: "bot[bot]", type: "Bot" }, body: "x", recordedBy: "ai-review/main" },
    {
      id: "3",
      kind: "issue-comment",
      author: { login: "bot[bot]", type: "Bot" },
      body: `Summary\n<!-- review-bot:summary bot=ai-review/other run=1 sha=${"a".repeat(40)} fpv=1 -->`,
    },
    { id: "4", kind: "issue-comment", author: { login: "bot[bot]", type: "Bot" }, body: "Could not complete.\n<!-- review-bot:failure bot=ai-review/main -->" },
  ];
  const platform = new CapturingPlatform({ ...fixture, kind: fixture.kind, getPullRequest: () => fixture.getPullRequest(), getDiff: (s) => fixture.getDiff(s), listComments: async () => comments });
  assert.deepEqual((await platform.listComments()).map((c) => c.id), ["1"]);
  assert.equal(await platform.getDiff("0123456"), undefined);
  assert.match((await platform.getDiff()) ?? "", /^diff --git/);
  assert.equal(platform.kind, "eval:fixture");
});
