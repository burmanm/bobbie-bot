/**
 * Validation by replay (R-5 step 5; L-4 step 6) on the eval fixture PR
 * store-reset, with pi's scripted provider for both variants: no network,
 * no key. The scripted model proves the mechanics (E-4), never review
 * quality: the "candidate" scripts stand for what an edited REVIEW.md would
 * make a model do.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { Value } from "typebox/value";
import { applyReviewMdEdit, type LearnProposal, LearnProposal as LearnProposalSchema, PROPOSAL_SCHEMA_VERSION, type ProposalEdit } from "../core/index.ts";
import { finding, findingOutcome, prOutcomesWith, runRecordWith } from "../core/test-fixtures.ts";
import { parseVariants } from "../eval/variants.ts";
import { FixturePrReader } from "../platform/index.ts";
import { DirectoryStore } from "../store/index.ts";
import { ValidateError, validateProposal } from "./validate.ts";
import { createHash } from "node:crypto";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "eval", "fixtures", "corpus");
const PR_DIR = join(FIXTURE, "prs", "store-reset");
const PR = JSON.parse(readFileSync(join(PR_DIR, "pr.json"), "utf8")) as { repo: string; number: number; baseSha: string; headSha: string };
const SCRIPT = readFileSync(join(FIXTURE, "scripts", "baseline", "store-reset.json"), "utf8");
const REVIEW_MD = readFileSync(join(PR_DIR, "base", "REVIEW.md"), "utf8");
const FP = "f".repeat(64);
const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

const work = realpathSync(mkdtempSync(join(tmpdir(), "learn-validate-")));
after(() => rmSync(work, { recursive: true, force: true }));
let n = 0;

interface Setup {
  action: LearnProposal["action"];
  edit?: ProposalEdit;
  /** Where the cluster's unwanted finding was: the scripted finding is at pkg/store/store.go:31 (and :26). */
  unwantedLine?: number;
  keepLine?: number;
  missedLine?: number;
  /** Does each side's scripted model report the finding? */
  baseline: boolean;
  candidate: boolean;
  /** R-9: the edit targets the rules repository's org/REVIEW.md. */
  rules?: boolean;
}

const ORG_MD = "# Organization\n\n## Don't flag\n\n- Generated code.\n";
const RULES_REF = `example/rules@${"9".repeat(40)}`;

async function setup(s: Setup) {
  const dir = join(work, `t${n++}`);
  const store = new DirectoryStore(join(dir, "store"), "main");
  await store.putRunRecord(runRecordWith({ repo: PR.repo, pr: PR.number, runId: "run-42", at: "2026-11-20T10:00:00Z", baseSha: PR.baseSha, headSha: PR.headSha, findings: [finding({ status: "published", fingerprint: FP })] }));
  if (s.keepLine !== undefined) {
    await store.putOutcomes(prOutcomesWith(PR.number, [findingOutcome({ runId: "run-42", outcome: "fixed", path: "pkg/store/store.go", anchor: { path: "pkg/store/store.go", startLine: s.keepLine, endLine: s.keepLine } })], PR.repo));
  }
  const knowledge = join(dir, "knowledge");
  mkdirSync(knowledge, { recursive: true });
  writeFileSync(join(knowledge, "REVIEW.md"), REVIEW_MD);
  writeFileSync(join(knowledge, "AGENTS.md"), readFileSync(join(PR_DIR, "base", "AGENTS.md"), "utf8"));
  const rulesDir = join(dir, "rules");
  mkdirSync(join(rulesDir, "org"), { recursive: true });
  writeFileSync(join(rulesDir, "org", "REVIEW.md"), ORG_MD);
  writeFileSync(join(rulesDir, "README.md"), "not copied");
  const drafted = s.rules === true ? ORG_MD : REVIEW_MD;
  const edit = s.edit ?? { op: "add", section: "Don't flag", text: "Put after Reset in pkg/store: Reset is never called in production." };
  const applied = applyReviewMdEdit(drafted, edit);
  assert.ok(applied.ok);
  const line = s.unwantedLine;
  const proposal: LearnProposal = {
    tool: "review-bot",
    toolVersion: "0.0.0",
    repo: PR.repo,
    generatedAt: "2026-11-30T00:00:00.000Z",
    kind: "learn-proposal",
    schemaVersion: PROPOSAL_SCHEMA_VERSION as 1,
    name: "main",
    id: "0123456789ab",
    action: s.action,
    cluster:
      s.action === "focus-on"
        ? { kind: "missed", pattern: "pkg/**/*.go", prs: [PR.number], findings: [], missed: [{ prNumber: PR.number, path: "pkg/store/store.go", startLine: s.missedLine!, endLine: s.missedLine!, droppedNearby: false }] }
        : {
            kind: "outcomes",
            outcome: "wrong",
            category: "correctness",
            pattern: "pkg/**/*.go",
            prs: [PR.number],
            findings: line === undefined ? [] : [{ prNumber: PR.number, commentId: "1", runId: "run-42", fingerprint: FP, path: "pkg/store/store.go", startLine: line, endLine: line, tag: "important", mechanizable: false, counted: true }],
            missed: [],
          },
    ...(s.rules === true ? { target: { repo: "example/rules", path: "org/REVIEW.md" } } : {}),
    reviewMd: { sha256: sha(drafted) },
    status: "drafted",
    edit,
    editedSha256: sha(applied.text),
    learner: { model: "scripted/learner", servedModels: [], costUsd: 0, usageComplete: true, outcome: "ok" },
  };
  await store.putProposal(proposal);
  const scripts = (on: boolean, name: string) => {
    const d = join(dir, "scripts", name);
    mkdirSync(d, { recursive: true });
    if (on) writeFileSync(join(d, `pr-${PR.number}.json`), SCRIPT);
    return d;
  };
  const variants = parseVariants(JSON.stringify({ variants: [{ name: "a", scripts: scripts(s.baseline, "a") }, { name: "b", scripts: scripts(s.candidate, "b") }] }), dir);
  const run = () =>
    validateProposal({
      store,
      proposal,
      ...(s.rules === true ? { rulesDir, rulesRef: RULES_REF } : { knowledgeDir: knowledge }),
      variants,
      runsPerCase: 2,
      outDir: join(dir, "out"),
      runsDir: join(work, "runs"),
      now: () => new Date("2026-12-01T12:00:00.000Z"),
      resolveBase: async (_repo, base) => base,
      source: () => {
        const fixture = new FixturePrReader(PR_DIR);
        return { reader: fixture, snapshots: fixture.snapshots() };
      },
    });
  return { store, proposal, run, dir, knowledge, rulesDir };
}

test("Don't flag: passes when the unwanted finding goes and nothing fixed is lost; stored in the proposal with the eval report", async () => {
  const { run, store, proposal, dir } = await setup({ action: "dont-flag", unwantedLine: 31, baseline: true, candidate: false });
  const r = await run();
  assert.equal(r.validation.verdict, "pass", r.validation.reasons.join("; "));
  assert.deepEqual(r.validation.cases[0]!.runs, { baseline: 2, candidate: 2 });
  assert.deepEqual(r.validation.cases[0]!.unwanted.map((u) => [u.baseline, u.candidate]), [[2, 0]]);
  assert.equal(r.validation.scripted, true);
  const stored = await store.getProposal(proposal.repo, proposal.id);
  assert.ok(Value.Check(LearnProposalSchema, stored));
  assert.equal(stored!.validation!.verdict, "pass");
  for (const f of ["corpus.json", "eval.json", "eval.md", "validation.json", "knowledge/baseline/REVIEW.md", "knowledge/candidate/REVIEW.md", "knowledge/candidate/AGENTS.md"]) assert.ok(existsSync(join(dir, "out", f)), f);
  assert.match(readFileSync(join(dir, "out", "knowledge", "candidate", "REVIEW.md"), "utf8"), /Put after Reset in pkg\/store/);
  assert.doesNotMatch(readFileSync(join(dir, "out", "knowledge", "baseline", "REVIEW.md"), "utf8"), /Put after Reset in pkg\/store/);
  const corpus = JSON.parse(readFileSync(join(dir, "out", "corpus.json"), "utf8")) as { cases: Array<{ id: string; labels?: Array<{ verdict: string }> }> };
  assert.deepEqual(corpus.cases.map((c) => [c.id, c.labels?.[0]?.verdict]), [["pr-42", "wrong"]]);
  assert.match(r.markdown, /baseline/);
});

test("Don't flag: fails while the unwanted finding stays; inconclusive when the baseline never produced it", async () => {
  const stays = await (await setup({ action: "dont-flag", unwantedLine: 31, baseline: true, candidate: true })).run();
  assert.equal(stays.validation.verdict, "fail");
  assert.match(stays.validation.reasons[0]!, /still produced an unwanted finding at pkg\/store\/store\.go:31 in 2 of 2/);
  const never = await (await setup({ action: "dont-flag", unwantedLine: 5, baseline: true, candidate: false })).run();
  assert.equal(never.validation.verdict, "inconclusive");
  assert.match(never.validation.reasons.join(" "), /nothing to remove/);
});

test("an edit that loses a fixed finding fails", async () => {
  const r = await (await setup({ action: "dont-flag", unwantedLine: 5, keepLine: 31, baseline: true, candidate: false })).run();
  assert.equal(r.validation.verdict, "fail");
  assert.match(r.validation.reasons.join(" "), /lost a fixed finding at pkg\/store\/store\.go:31/);
});

test("Focus on: passes only when the candidate finds the missed issue in more than half its runs", async () => {
  const edit: ProposalEdit = { op: "add", section: "Focus on", text: "Does every method still work after Reset?" };
  const found = await (await setup({ action: "focus-on", edit, missedLine: 31, baseline: false, candidate: true })).run();
  assert.equal(found.validation.verdict, "pass", found.validation.reasons.join("; "));
  assert.deepEqual(found.validation.cases[0]!.missed.map((m) => [m.baseline, m.candidate]), [[0, 2]]);
  const notFound = await (await setup({ action: "focus-on", edit, missedLine: 31, baseline: false, candidate: false })).run();
  assert.equal(notFound.validation.verdict, "fail");
});

test("refused before any replay: a REVIEW.md that changed since drafting, an edit that no longer applies, a proposal that is not drafted", async () => {
  const { run, knowledge, store, proposal } = await setup({ action: "dont-flag", unwantedLine: 31, baseline: true, candidate: false });
  writeFileSync(join(knowledge, "REVIEW.md"), `${REVIEW_MD}\n- changed\n`);
  await assert.rejects(run(), /not the one proposal 0123456789ab was drafted against/);
  await assert.rejects(
    validateProposal({ store, proposal: { ...proposal, status: "declined" }, knowledgeDir: knowledge, variants: [], runsPerCase: 1, outDir: join(work, "x"), runsDir: join(work, "runs") }),
    ValidateError,
  );
});

test("a source PR without a stored run record is not replayed, and says so", async () => {
  const { store, proposal } = await setup({ action: "dont-flag", unwantedLine: 31, baseline: true, candidate: false });
  const other = { ...proposal, cluster: { ...proposal.cluster, prs: [PR.number, 99] } };
  await store.putProposal(other);
  const r = await validateProposal({
    store,
    proposal: other,
    knowledgeDir: join(work, `t${n - 1}`, "knowledge"),
    variants: parseVariants(JSON.stringify({ variants: [{ name: "x", scripts: join(work, `t${n - 1}`, "scripts", "b") }] }), work),
    runsPerCase: 1,
    outDir: join(work, `t${n - 1}`, "out2"),
    runsDir: join(work, "runs"),
    resolveBase: async (_r, b) => b,
    source: () => {
      const fixture = new FixturePrReader(PR_DIR);
      return { reader: fixture, snapshots: fixture.snapshots() };
    },
  });
  assert.deepEqual(r.validation.skipped, [{ prNumber: 99, reason: "no stored run record of the PR to replay" }]);
  assert.match(r.validation.reasons.join(" "), /PR 99 not replayed/);
});

test("R-9: a proposal for the rules repository replays with the rules as both sides and its target edited in the candidate; the base trees keep the repository's own knowledge", async () => {
  const { run, dir, store, proposal } = await setup({ action: "dont-flag", unwantedLine: 31, baseline: true, candidate: false, rules: true });
  const r = await run();
  assert.equal(r.validation.verdict, "pass", r.validation.reasons.join("; "));
  assert.equal(readFileSync(join(dir, "out", "rules", "baseline", "org", "REVIEW.md"), "utf8"), ORG_MD);
  assert.match(readFileSync(join(dir, "out", "rules", "candidate", "org", "REVIEW.md"), "utf8"), /- Put after Reset in pkg\/store/);
  assert.ok(!existsSync(join(dir, "out", "rules", "candidate", "README.md")), "only the files the review reads are copied");
  assert.ok(!existsSync(join(dir, "out", "knowledge")), "no knowledge override: the cases' base trees apply");
  assert.equal((await store.getProposal(proposal.repo, proposal.id))?.validation?.verdict, "pass");
});

test("R-9: a rules proposal without the rules directory, or with one not drafted against, is refused before any replay", async () => {
  const { proposal, store, rulesDir, dir } = await setup({ action: "dont-flag", unwantedLine: 31, baseline: true, candidate: false, rules: true });
  const variants = parseVariants(JSON.stringify({ variants: [{ name: "a", scripts: join(dir, "scripts", "a") }] }), dir);
  const base = { store, proposal, variants, runsPerCase: 1, outDir: join(dir, "out2"), runsDir: join(work, "runs") };
  await assert.rejects(validateProposal(base), /give the rules repository's files \(--rules-dir\)/);
  await assert.rejects(validateProposal({ ...base, rulesDir }), /has no rules\.json; name its commit with --rules-ref/);
  writeFileSync(join(rulesDir, "org", "REVIEW.md"), `${ORG_MD}- Changed.\n`);
  await assert.rejects(validateProposal({ ...base, rulesDir, rulesRef: RULES_REF }), (e: unknown) => e instanceof ValidateError && /not the one proposal 0123456789ab was drafted against/.test(e.message));
  const other = { ...proposal, target: { repo: "example/rules", path: "repos/other/REVIEW.md" } };
  await assert.rejects(validateProposal({ ...base, proposal: other, rulesDir, rulesRef: RULES_REF }), /is not read by example\/widget's review/);
});
