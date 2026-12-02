/**
 * Validation by replay (R-5 step 5; L-4 step 6): re-run a drafted
 * proposal's source PRs through `review-bot eval`'s replay with the current
 * `REVIEW.md` (variant `baseline`) and the edited one (`candidate`), then
 * judge mechanically (src/core/learn-validate.ts) and store the verdict in
 * the proposal. The eval report of the two variants is written next to it,
 * for the PR's reviewer to judge under E-5.
 *
 * The models come from a variants file (P-4: no default): one variant is
 * used for both sides, or two (baseline first). The command sets the
 * reviewed repository's knowledge on both: a directory with the current
 * `AGENTS.md`, `REVIEW.md` and `.review/` files, and a copy with the edit.
 * The current `REVIEW.md` must be the one the proposal was drafted against.
 *
 * A proposal for the rules repository (R-9 step 6) is replayed with the
 * rules repository's files as `rules` on both sides and its target file
 * edited in the candidate; the cases keep their base trees' knowledge.
 *
 * The replay reads the PRs from GitHub through `gh`, read-only, like `eval`,
 * and runs the real pipeline under the same isolation (C-3a): it belongs on
 * a workstation or in a job built like the review job, never next to a
 * token that can write.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyReviewMdEdit,
  BASELINE_VARIANT,
  buildEvalReport,
  CANDIDATE_VARIANT,
  type EvalCase,
  type EvalReport,
  judgeValidation,
  isRulesFileName,
  type LearnProposal,
  proposalFile,
  type ProposalValidation,
  RULES_LEVELS,
  RULES_SOURCE_FILE,
  rulesLevelDir,
  renderEvalMarkdown,
  validationCorpus,
  validationPlan,
} from "../core/index.ts";
import { GhHistory } from "../platform/history-github.ts";
import type { Store } from "../store/index.ts";
import { type CaseSource, replayCorpus } from "../eval/replay.ts";
import type { Variant } from "../eval/variants.ts";

export interface ValidateOptions {
  store: Store;
  proposal: LearnProposal;
  /**
   * The repository's current knowledge: `REVIEW.md` (as drafted against),
   * and `AGENTS.md`, `.review/` when present. For a proposal that targets
   * the rules repository (R-9) it is not needed: the cases' base trees are.
   */
  knowledgeDir?: string;
  /** R-9: the rules repository's current files, for a proposal that targets one of them (and as the rules of both sides). */
  rulesDir?: string;
  /** owner/name@<sha> of `rulesDir`, when it has no `rules.json`. */
  rulesRef?: string;
  /** One (both sides) or two (baseline, candidate). */
  variants: readonly Variant[];
  runsPerCase: number;
  /** Corpus, knowledge copies, replays, reports. */
  outDir: string;
  /** Parent of the run directories (C-3a: outside every read root). */
  runsDir: string;
  name?: string;
  modcache?: string;
  repoDirs?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  log?: (line: string) => void;
  now?: () => Date;
  /** Tests: where a case is read from (default: GitHub through `gh`). */
  source?: (c: EvalCase) => CaseSource;
  /** The merge base of a recorded run's base and head (default: GitHub through `gh`). */
  resolveBase?: (repo: string, base: string, head: string) => Promise<string>;
}

export interface ValidateResult {
  validation: ProposalValidation;
  report: EvalReport;
  markdown: string;
}

export class ValidateError extends Error {
  override name = "ValidateError";
}

const sha256 = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

/** The knowledge files the pipeline reads (A-5), copied into `dest` with `REVIEW.md` replaced. */
function knowledgeCopy(src: string, dest: string, reviewMd: string): void {
  mkdirSync(join(dest, ".review"), { recursive: true });
  writeFileSync(join(dest, "REVIEW.md"), reviewMd);
  if (existsSync(join(src, "AGENTS.md"))) copyFileSync(join(src, "AGENTS.md"), join(dest, "AGENTS.md"));
  const review = join(src, ".review");
  if (existsSync(review)) {
    for (const f of readdirSync(review)) if (/^[A-Za-z0-9._-]+-guidelines\.md$/.test(f) || f === "review-bot.yaml") copyFileSync(join(review, f), join(dest, ".review", f));
  }
}

/** The rules files the review reads for `repo` (R-9), copied into `dest`, with `target` replaced by `text` when given. */
function rulesCopy(src: string, dest: string, repo: string, target?: { path: string; text: string }): void {
  for (const level of RULES_LEVELS) {
    const dir = rulesLevelDir(level, repo);
    const from = join(src, dir);
    mkdirSync(join(dest, dir), { recursive: true });
    if (!existsSync(from)) continue;
    for (const f of readdirSync(from)) if (isRulesFileName(f) && statSync(join(from, f)).isFile()) copyFileSync(join(from, f), join(dest, dir, f));
  }
  if (existsSync(join(src, RULES_SOURCE_FILE))) copyFileSync(join(src, RULES_SOURCE_FILE), join(dest, RULES_SOURCE_FILE));
  if (target !== undefined) writeFileSync(join(dest, target.path), target.text);
}

export async function validateProposal(o: ValidateOptions): Promise<ValidateResult> {
  const p = o.proposal;
  const log = o.log ?? (() => {});
  if (p.status !== "drafted" || p.edit === undefined) throw new ValidateError(`proposal ${p.id} is ${p.status}: only a drafted edit is validated`);
  if (o.variants.length < 1 || o.variants.length > 2) throw new ValidateError("give one variant (both sides) or two (baseline, candidate)");
  const file = proposalFile(p);
  let source: string;
  if (p.target !== undefined) {
    // R-9: the edit lands in the rules repository; its file must be one the source repository's review reads.
    if (o.rulesDir === undefined) throw new ValidateError(`proposal ${p.id} edits ${p.target.repo}'s ${file}: give the rules repository's files (--rules-dir)`);
    if (!RULES_LEVELS.some((l) => `${rulesLevelDir(l, p.repo)}/REVIEW.md` === p.target!.path)) throw new ValidateError(`${file} is not read by ${p.repo}'s review`);
    if (o.rulesRef === undefined && !existsSync(join(o.rulesDir, RULES_SOURCE_FILE))) throw new ValidateError(`${o.rulesDir} has no ${RULES_SOURCE_FILE}; name its commit with --rules-ref`);
    source = o.rulesDir;
  } else {
    if (o.knowledgeDir === undefined) throw new ValidateError("give the repository's knowledge (--knowledge-dir)");
    source = o.knowledgeDir;
  }
  const currentPath = join(source, p.target === undefined ? "REVIEW.md" : p.target.path);
  if (!existsSync(currentPath)) throw new ValidateError(`no ${file} in ${source}`);
  const current = readFileSync(currentPath, "utf8");
  if (sha256(current) !== p.reviewMd.sha256) throw new ValidateError(`${file} in ${source} is not the one proposal ${p.id} was drafted against; draft it again`);
  const applied = applyReviewMdEdit(current, p.edit);
  if (!applied.ok) throw new ValidateError(`the edit no longer applies: ${applied.reason}`);
  const editedSha = sha256(applied.text);
  if (p.editedSha256 !== undefined && p.editedSha256 !== editedSha) throw new ValidateError("the edit gives another text than when it was drafted");

  const [records, outcomes] = await Promise.all([o.store.listRunRecords(p.repo), Promise.all((await o.store.listOutcomePrs(p.repo)).map((n) => o.store.getOutcomes(p.repo, n)))]);
  const plan = validationPlan(p, records, outcomes.filter((x) => x !== undefined));
  const resolveBase = o.resolveBase ?? ((repo, base, head) => new GhHistory(repo).mergeBase(base, head));
  const bases = new Map<string, string>();
  for (const c of plan.cases) bases.set(c.id, await resolveBase(p.repo, c.baseSha, c.headSha));
  const corpus = validationCorpus(p, plan, bases);

  mkdirSync(o.outDir, { recursive: true });
  writeFileSync(join(o.outDir, "corpus.json"), `${JSON.stringify(corpus, null, 2)}\n`);
  let side: (v: Variant, name: string, dir: string) => Variant;
  let baseDir: string;
  let candDir: string;
  if (p.target !== undefined) {
    // R-9: both sides read the rules repository's files; the candidate's target file is edited. Knowledge stays the base trees'.
    baseDir = join(o.outDir, "rules", BASELINE_VARIANT);
    candDir = join(o.outDir, "rules", CANDIDATE_VARIANT);
    rulesCopy(o.rulesDir!, baseDir, p.repo);
    rulesCopy(o.rulesDir!, candDir, p.repo, { path: p.target.path, text: applied.text });
    const ref = o.rulesRef;
    side = (v, name, dir) => ({ ...v, name, rules: { dir, ...(ref === undefined ? {} : { ref }) } });
  } else {
    baseDir = join(o.outDir, "knowledge", BASELINE_VARIANT);
    candDir = join(o.outDir, "knowledge", CANDIDATE_VARIANT);
    knowledgeCopy(o.knowledgeDir!, baseDir, current);
    knowledgeCopy(o.knowledgeDir!, candDir, applied.text);
    side = (v, name, dir) => ({ ...v, name, knowledge: { ...v.knowledge, [p.repo]: { dir } } });
  }
  const variants = [side(o.variants[0]!, BASELINE_VARIANT, baseDir), side(o.variants[1] ?? o.variants[0]!, CANDIDATE_VARIANT, candDir)];

  log(`learn validate ${p.repo} ${p.id}: ${plan.cases.length} PR(s) × 2 variants × ${o.runsPerCase} run(s)${plan.skipped.length > 0 ? `; ${plan.skipped.length} PR(s) not replayable` : ""}`);
  const replay =
    plan.cases.length === 0
      ? { cases: [], variants: variants.map((v) => ({ name: v.name, scripted: v.scripts !== undefined, runs: [] })) }
      : await replayCorpus({
          corpusDir: o.outDir,
          cases: corpus.cases,
          variants,
          runsPerCase: o.runsPerCase,
          runsDir: o.runsDir,
          outDir: join(o.outDir, "replay"),
          ...(o.name === undefined ? {} : { name: o.name }),
          ...(o.modcache === undefined ? {} : { modcache: o.modcache }),
          ...(o.repoDirs === undefined ? {} : { repoDirs: o.repoDirs }),
          ...(o.signal === undefined ? {} : { signal: o.signal }),
          ...(o.now === undefined ? {} : { now: o.now }),
          ...(o.source === undefined ? {} : { source: o.source }),
          log,
        });
  const report = buildEvalReport({ corpus, toolVersion: p.toolVersion, cases: replay.cases, runsPerCase: o.runsPerCase, variants: replay.variants, baseline: BASELINE_VARIANT });
  const markdown = renderEvalMarkdown(report);
  const validation = judgeValidation({
    proposal: p,
    plan,
    runs: replay.variants.flatMap((v) => v.runs),
    runsPerCase: o.runsPerCase,
    editedSha256: editedSha,
    scripted: replay.variants.some((v) => v.scripted),
    at: (o.now ?? (() => new Date()))().toISOString(),
  });
  writeFileSync(join(o.outDir, "eval.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(o.outDir, "eval.md"), markdown);
  writeFileSync(join(o.outDir, "validation.json"), `${JSON.stringify(validation, null, 2)}\n`);
  await o.store.putProposal({ ...p, validation });
  log(`learn validate ${p.repo} ${p.id}: ${validation.verdict}${validation.reasons.length > 0 ? ` (${validation.reasons[0]})` : ""}`);
  return { validation, report, markdown };
}
