/**
 * The replay harness (R-3 step 5, E-4): every selected case of a corpus,
 * through the real pipeline S-1 … S-8 (`runReview`), for every variant,
 * `runsPerCase` times, with a platform that captures the would-be review
 * instead of posting it. Each run leaves, under `outDir/<variant>/<case>/`:
 *
 *   run-<n>.review.json   the captured review in GitHub payload shape (the
 *                         dry run's output, as review-process
 *                         `Claude outputs/*.json`)
 *   run-<n>.record.json   the run record (A-6)
 *
 * and an `EvalRun` that src/core/eval.ts scores. Runs go one at a time, in
 * variant, case, run order. The run directories (snapshots, stage files) go
 * into a fresh directory under `runsDir`, which must be isolated (C-3a).
 *
 * The model comes from the variant (P-4); a variant with `scripts` uses
 * pi's scripted provider, which tests the harness and never measures review
 * quality (E-4). Drafts are reviewed (a case is a snapshot, whatever its
 * draft state today); skip labels and paths still apply, and a skipped run
 * hits nothing.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createAcpAgentStep,
  createModelRuntime,
  createPiSdkAgentStep,
  createRoutedAgentStep,
  createScriptedProvider,
  type AgentStep,
  type Script,
} from "../agent/index.ts";
import { type EvalCase, type EvalCaseInput, type EvalRun, evalRunFromRecord, type HistorySource, isFixtureSource, type PrSource } from "../core/index.ts";
import { acpAgentsFromSettings } from "../pipeline/acp-agents.ts";
import { agentDirStepOptions, loadAgentDir } from "../pipeline/agent-dir.ts";
import { type AgentSettings, ConfigError, PIPELINE_ROLES } from "../pipeline/agent-settings.ts";
import type { ConfigInputs } from "../pipeline/config.ts";
import { runReview, type ReviewRunResult } from "../pipeline/run.ts";
import {
  FixturePrReader,
  GhPrReader,
  GhTarballSnapshots,
  GitArchiveSnapshots,
  type PrReader,
  type SnapshotSource,
} from "../platform/index.ts";
import { GhHistory } from "../platform/history-github.ts";
import { AtHeadReader } from "../platform/history-head.ts";
import { CapturingPlatform } from "./capturing-platform.ts";
import { fixtureDir } from "./corpus.ts";
import type { Variant } from "./variants.ts";

export const EVAL_TRIGGER = "eval";

/** Where one run of a case reads from. */
export interface CaseSource {
  reader: PrReader;
  snapshots: SnapshotSource;
  history?: { source: HistorySource; asOf?: () => string | undefined };
  /** After the PR has been read: why the case's snapshot is not the one the manifest names, if it is not. */
  check?: () => string | undefined;
}

export interface ReplayOptions {
  /** The manifest's directory. */
  corpusDir: string;
  cases: readonly EvalCase[];
  variants: readonly Variant[];
  runsPerCase: number;
  /** Parent of the run directories; a fresh `eval-*` directory is made in it. */
  runsDir: string;
  /** Captured reviews and run records. */
  outDir: string;
  /** Reviewer name: whose check runs mark the bot's own comments (default main). */
  name?: string;
  /** Dependency source cache for every run (default none, so runs do not depend on the machine). */
  modcache?: string;
  /** Local clones for PR cases, by repository: trees by `git archive` instead of tarballs through `gh`. */
  repoDirs?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** Tests: the pipeline's clock and the harness's wall clock (ms). */
  now?: () => Date;
  clock?: () => number;
  /** Tests: where a case is read from. Default: its fixture, or GitHub read-only through `gh`. */
  source?: (c: EvalCase) => CaseSource;
}

export interface ReplayResult {
  cases: EvalCaseInput[];
  variants: Array<{ name: string; description?: string; scripted: boolean; runs: EvalRun[] }>;
}

export class ReplayError extends Error {
  override name = "ReplayError";
}

function defaultSource(o: ReplayOptions, c: EvalCase): CaseSource {
  if (isFixtureSource(c.source)) {
    const fixture = new FixturePrReader(fixtureDir(o.corpusDir, c));
    return { reader: fixture, snapshots: fixture.snapshots() };
  }
  const s: PrSource = c.source;
  const history = new GhHistory(s.repo);
  const reader = new AtHeadReader(new GhPrReader(s.repo, s.number, undefined, `ai-review/${o.name ?? "main"}`), history, s.headSha, {
    ...(s.asOf === undefined ? {} : { asOf: s.asOf }),
    ...(o.log === undefined ? {} : { log: o.log }),
  });
  const repoDir = o.repoDirs?.[s.repo];
  return {
    reader,
    snapshots: repoDir !== undefined ? new GitArchiveSnapshots(resolve(repoDir)) : new GhTarballSnapshots(s.repo),
    history: { source: history, asOf: () => reader.cutoff },
    check: () => {
      const base = reader.info?.baseSha;
      if (base !== undefined && base !== s.baseSha) return `base mismatch: the manifest names ${s.baseSha.slice(0, 12)}, the replay's merge base is ${base.slice(0, 12)}`;
      if (reader.info !== undefined && !reader.info.inPrCommits) o.log?.(`case ${c.id}: head ${s.headSha.slice(0, 12)} is not among the PR's commits today`);
      return undefined;
    },
  };
}

/** The scripted model's script for one case, read once before anything runs. */
function readScripts(v: Variant, cases: readonly EvalCase[]): Map<string, Script> {
  const scripts = new Map<string, Script>();
  if (v.scripts === undefined) return scripts;
  for (const c of cases) {
    const file = join(v.scripts, `${c.id}.json`);
    if (!existsSync(file)) {
      scripts.set(c.id, { reviewer: [] });
      continue;
    }
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      throw new ReplayError(`variant ${v.name}: cannot read script ${file}: ${(e as Error).message}`);
    }
    if (typeof data !== "object" || data === null || Array.isArray(data) || !Object.values(data).every(Array.isArray) || Object.keys(data).length === 0) {
      throw new ReplayError(`variant ${v.name}: script ${file} must map model ids to arrays of turns`);
    }
    scripts.set(c.id, data as Script);
  }
  return scripts;
}

interface PreparedVariant {
  variant: Variant;
  settings?: AgentSettings;
  scripts: Map<string, Script>;
}

/** One run's model step and role → model map (P-4: only what the variant says). */
function agentFor(p: PreparedVariant, caseId: string): { agentStep: AgentStep; models: NonNullable<ConfigInputs["models"]>; extraProviders: Parameters<typeof createModelRuntime>[0] } {
  const v = p.variant;
  const models: NonNullable<ConfigInputs["models"]> = { ...v.models };
  const withAgentDir = v.agentDir === undefined ? {} : agentDirStepOptions(v.agentDir, p.settings!, true);
  let pi: AgentStep;
  let extraProviders: Parameters<typeof createModelRuntime>[0] = {};
  const script = p.scripts.get(caseId);
  if (script !== undefined) {
    // A fresh provider per run: each run consumes the script from the start.
    const scripted = createScriptedProvider(script);
    for (const role of PIPELINE_ROLES) if (script[role] !== undefined && models[role] === undefined) models[role] = `scripted/${role}`;
    extraProviders = { providers: [scripted.provider] };
    pi = createPiSdkAgentStep({ ...extraProviders, ...withAgentDir, retry: { enabled: false } });
  } else {
    pi = createPiSdkAgentStep(withAgentDir);
  }
  // R-7 step 4: the agent directory's ACP agents, the variant's of the same name over them.
  const agents = { ...(v.agentDir === undefined || p.settings === undefined ? {} : acpAgentsFromSettings(p.settings, v.agentDir, process.env)), ...v.acpAgents };
  const acp = Object.keys(agents).length > 0 ? { acp: createAcpAgentStep({ agents }) } : {};
  return { agentStep: createRoutedAgentStep({ pi, ...acp }), models, extraProviders };
}

/** The case's repository and PR number: from the manifest, or the fixture's pr.json. */
async function caseInput(o: ReplayOptions, c: EvalCase): Promise<EvalCaseInput> {
  if (!isFixtureSource(c.source)) return { case: c, repo: c.source.repo, number: c.source.number };
  const pr = await new FixturePrReader(fixtureDir(o.corpusDir, c)).getPullRequest();
  if (typeof pr.repo !== "string" || !Number.isInteger(pr.number) || pr.number < 1) throw new ReplayError(`case ${c.id}: pr.json needs repo and number`);
  return { case: c, repo: pr.repo, number: pr.number };
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export async function replayCorpus(o: ReplayOptions): Promise<ReplayResult> {
  if (!Number.isInteger(o.runsPerCase) || o.runsPerCase < 1) throw new ReplayError("runsPerCase must be at least 1");
  const log = o.log ?? (() => {});
  const clock = o.clock ?? (() => performance.now());
  const cases: EvalCaseInput[] = [];
  for (const c of o.cases) cases.push(await caseInput(o, c));

  // Everything a variant needs is read and checked before the first run.
  const runsRoot = resolve(o.runsDir);
  mkdirSync(runsRoot, { recursive: true });
  const forbiddenRoots = [o.corpusDir, runsRoot, ...(o.modcache === undefined ? [] : [o.modcache])].map((d) => resolve(d));
  const prepared: PreparedVariant[] = [];
  for (const v of o.variants) {
    let settings: AgentSettings | undefined;
    if (v.agentDir !== undefined) {
      try {
        settings = await loadAgentDir(v.agentDir, { explicit: true, forbiddenRoots });
      } catch (e) {
        if (e instanceof ConfigError) throw new ReplayError(`variant ${v.name}: agent directory: ${e.message}`);
        throw e;
      }
    }
    prepared.push({ variant: v, ...(settings === undefined ? {} : { settings }), scripts: readScripts(v, o.cases) });
  }
  const runsDir = mkdtempSync(join(runsRoot, "eval-"));
  log(`eval: ${o.cases.length} case(s) × ${o.variants.length} variant(s) × ${o.runsPerCase} run(s); run directories in ${runsDir}`);

  const result: ReplayResult = { cases, variants: [] };
  for (const [vi, p] of prepared.entries()) {
    const v = p.variant;
    const runs: EvalRun[] = [];
    for (const { case: c, repo } of cases) {
      const caseOut = join(o.outDir, v.name, c.id);
      mkdirSync(caseOut, { recursive: true });
      for (let n = 1; n <= o.runsPerCase; n++) {
        if (o.signal?.aborted) throw new ReplayError("stopped");
        const runId = `eval-${vi + 1}-${c.id}-${n}`;
        const ids = { variant: v.name, caseId: c.id, run: n, runId };
        const started = clock();
        let reviewResult: ReviewRunResult | undefined;
        let error: string | undefined;
        let platform: CapturingPlatform | undefined;
        try {
          const source = (o.source ?? ((x: EvalCase) => defaultSource(o, x)))(c);
          platform = new CapturingPlatform(source.reader);
          if (source.check !== undefined) {
            // Read the PR first (the reader caches it), so a wrong snapshot costs no model call.
            await source.reader.getPullRequest();
            error = source.check();
          }
          if (error === undefined) {
            const { agentStep, models, extraProviders } = agentFor(p, c.id);
            const knowledge = v.knowledge[repo];
            const agentDir = v.agentDir;
            const inputs: ConfigInputs = {
              models,
              thinking: { ...v.thinking },
              providers: { ...v.providers },
              skipDraft: false,
              ...(v.maxCostUsd === undefined ? {} : { runCostUsd: v.maxCostUsd }),
              ...(v.runTimeoutMs === undefined ? {} : { runTimeoutMs: v.runTimeoutMs }),
              ...(v.unverified === undefined ? {} : { unverified: v.unverified }),
            };
            reviewResult = await runReview({
              platform,
              snapshots: source.snapshots,
              agentStep,
              inputs,
              ...(agentDir === undefined || p.settings === undefined
                ? {}
                : { agent: { dir: agentDir, settings: p.settings, models: () => createModelRuntime({ ...extraProviders, agentDir }) } }),
              ...(o.name === undefined ? {} : { name: o.name }),
              ...(knowledge === undefined ? {} : { knowledgeOverride: knowledge }),
              ...(v.rules === undefined ? {} : { rules: v.rules }),
              ...(v.methodDir === undefined ? {} : { methodDir: v.methodDir }),
              ...(o.modcache === undefined ? {} : { modcache: resolve(o.modcache) }),
              runsDir,
              runId,
              trigger: EVAL_TRIGGER,
              ...(isFixtureSource(c.source) ? {} : { prRef: { repo: c.source.repo, number: c.source.number } }),
              ...(source.history === undefined ? {} : { history: source.history }),
              ...(o.now === undefined ? {} : { now: o.now }),
              ...(o.signal === undefined ? {} : { signal: o.signal }),
              log: (line) => log(`[${v.name} ${c.id} ${n}] ${line}`),
            });
          }
        } catch (e) {
          error = errorText(e);
        }
        if (o.signal?.aborted) throw new ReplayError("stopped");
        const run = evalRunFromRecord({ ...ids, wallMs: clock() - started }, reviewResult?.record, error);
        runs.push(run);
        if (platform !== undefined) writeFileSync(join(caseOut, `run-${n}.review.json`), `${JSON.stringify(platform.output, null, 2)}\n`);
        if (reviewResult?.record !== undefined) writeFileSync(join(caseOut, `run-${n}.record.json`), `${JSON.stringify(reviewResult.record, null, 2)}\n`);
        log(`eval ${v.name} ${c.id} run ${n}: ${run.status}, ${run.published.length} published${run.detail === undefined ? "" : ` (${run.detail})`}`);
      }
    }
    result.variants.push({ name: v.name, ...(v.description === undefined ? {} : { description: v.description }), scripted: v.scripts !== undefined, runs });
  }
  return result;
}
