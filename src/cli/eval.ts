/**
 * `review-bot eval` (R-3 step 5, E-4): replay a corpus (E-2) through the
 * real pipeline for one or more variants, capture the would-be reviews, and
 * write E-3's four numbers per variant and the mechanical diff of each
 * variant against the baseline, as `eval.json` and inert Markdown
 * (`eval.md`, also on stdout). The bot reports; people decide (E-5): the
 * exit code says whether the eval ran, never whether a variant is better.
 *
 * Exit codes: 0 written, 1 the corpus, a variant or the replay could not be
 * used (or the eval was stopped: then no report is written), 2 usage error.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BOT_VERSION, buildEvalReport, EVAL_ID_RE, EVAL_SPLITS, type EvalSplit, renderEvalMarkdown } from "../core/index.ts";
import { CorpusError, readCorpus, selectCases } from "../eval/corpus.ts";
import { readVariants, VariantsError } from "../eval/variants.ts";
import type { Io } from "./main.ts";

export const EVAL_USAGE = `  review-bot eval --corpus <manifest.json> --variants <variants.json> --out <dir>
                  [--runs <n>] [--baseline <variant>] [--split tune|held-out]
                  [--case <id>]... [--runs-dir <dir>] [--name main]
                  [--modcache <dir>] [--repo-dir <owner/name>=<dir>]... [--quiet]
                  Replay every case of the corpus (E-2) through the real
                  pipeline for each variant, capturing the would-be reviews
                  instead of posting them (E-4). --runs: runs per case
                  (default 3). The baseline is the first variant unless
                  --baseline names another. --out must be new or empty; it
                  gets eval.json, eval.md (also on stdout) and, per variant
                  and case, each run's review and run record. PR cases are
                  read from GitHub read-only through gh, trees through gh
                  or --repo-dir's clone
`;

const BOT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const MAX_RUNS = 20;

/** Injectable for tests. */
export interface EvalDeps {
  signal?: AbortSignal;
  now?: () => Date;
  clock?: () => number;
}

export async function runEvalCommand(argv: string[], io: Io, deps: EvalDeps = {}): Promise<number> {
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        corpus: { type: "string" },
        variants: { type: "string" },
        out: { type: "string" },
        runs: { type: "string" },
        baseline: { type: "string" },
        split: { type: "string" },
        case: { type: "string", multiple: true },
        "runs-dir": { type: "string" },
        name: { type: "string" },
        modcache: { type: "string" },
        "repo-dir": { type: "string", multiple: true },
        quiet: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`eval: ${(e as Error).message}\n\n${EVAL_USAGE}`);
    return 2;
  }
  if (a.help) {
    io.stdout(EVAL_USAGE);
    return 0;
  }
  const problems: string[] = [];
  for (const flag of ["corpus", "variants", "out"] as const) if (a[flag] === undefined || a[flag] === "") problems.push(`--${flag} is required`);
  const runs = a.runs === undefined ? 3 : /^[1-9][0-9]*$/.test(a.runs) ? Number(a.runs) : NaN;
  if (!(runs >= 1 && runs <= MAX_RUNS)) problems.push(`--runs must be a whole number from 1 to ${MAX_RUNS}: ${JSON.stringify(a.runs)}`);
  if (a.split !== undefined && !(EVAL_SPLITS as readonly string[]).includes(a.split)) problems.push(`--split must be ${EVAL_SPLITS.join(" or ")}: ${JSON.stringify(a.split)}`);
  for (const id of a.case ?? []) if (!EVAL_ID_RE.test(id)) problems.push(`invalid --case: ${JSON.stringify(id)}`);
  if (a.name !== undefined && !BOT_NAME_RE.test(a.name)) problems.push(`invalid --name: ${JSON.stringify(a.name)}`);
  const repoDirs: Record<string, string> = {};
  for (const v of a["repo-dir"] ?? []) {
    const eq = v.indexOf("=");
    const repo = v.slice(0, eq);
    if (eq <= 0 || !REPO_RE.test(repo) || v.slice(eq + 1) === "") problems.push(`--repo-dir must be <owner/name>=<dir>: ${JSON.stringify(v)}`);
    else repoDirs[repo] = resolve(v.slice(eq + 1));
  }
  const out = a.out === undefined || a.out === "" ? undefined : resolve(a.out);
  if (out !== undefined && existsSync(out) && readdirSync(out).length > 0) problems.push(`--out ${a.out} is not empty: give a new or empty directory`);
  if (problems.length > 0) {
    io.stderr(`eval: ${problems.join("; ")}\n\n${EVAL_USAGE}`);
    return 2;
  }

  let corpus, cases, variants;
  try {
    const loaded = readCorpus(resolve(a.corpus!));
    corpus = loaded;
    cases = selectCases(loaded.corpus, { ...(a.split === undefined ? {} : { split: a.split as EvalSplit }), ...(a.case === undefined ? {} : { ids: a.case }) });
    variants = readVariants(resolve(a.variants!));
  } catch (e) {
    if (e instanceof CorpusError) {
      io.stderr(`eval: corpus: ${e.message}\n`);
      return 1;
    }
    if (e instanceof VariantsError) {
      io.stderr(`eval: variants ${a.variants}: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
  if (a.baseline !== undefined && !variants.some((v) => v.name === a.baseline)) {
    io.stderr(`eval: --baseline ${JSON.stringify(a.baseline)} is not a variant in ${a.variants} (${variants.map((v) => v.name).join(", ")})\n\n${EVAL_USAGE}`);
    return 2;
  }

  // The replay loads pi; other commands must not (F-7).
  const { replayCorpus, ReplayError } = await import("../eval/replay.ts");
  const log = a.quiet ? () => {} : (line: string) => io.stderr(`[review-bot] ${line}\n`);
  mkdirSync(out!, { recursive: true });
  let replay;
  try {
    replay = await replayCorpus({
      corpusDir: corpus.dir,
      cases,
      variants,
      runsPerCase: runs,
      runsDir: resolve(a["runs-dir"] ?? join(tmpdir(), "review-bot-runs")),
      outDir: out!,
      ...(a.name === undefined ? {} : { name: a.name }),
      ...(a.modcache === undefined ? {} : { modcache: resolve(a.modcache) }),
      repoDirs,
      log,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.clock === undefined ? {} : { clock: deps.clock }),
    });
  } catch (e) {
    if (e instanceof ReplayError) {
      io.stderr(`eval: ${e.message}${deps.signal?.aborted ? "; no report written" : ""}\n`);
      return 1;
    }
    throw e;
  }
  const report = buildEvalReport({
    corpus: corpus.corpus,
    toolVersion: BOT_VERSION,
    ...(a.split === undefined ? {} : { split: a.split as EvalSplit }),
    cases: replay.cases,
    runsPerCase: runs,
    variants: replay.variants,
    ...(a.baseline === undefined ? {} : { baseline: a.baseline }),
  });
  const markdown = renderEvalMarkdown(report);
  writeFileSync(join(out!, "eval.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(out!, "eval.md"), markdown);
  io.stdout(markdown);
  log(`eval ${corpus.corpus.name}: ${cases.length} case(s), ${variants.length} variant(s), ${runs} run(s) each; written to ${out}`);
  return 0;
}
