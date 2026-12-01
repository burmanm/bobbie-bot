/**
 * `review-bot learn` (R-5, L-1, L-4, L-6, L-8): the learn job.
 *
 *   learn report   the deterministic part (L-4 steps 1–3): clusters of
 *                  finding outcomes and missed issues from the store alone,
 *                  as Markdown or JSON. No network, no token, no clock.
 *
 * Exit codes: 0 done, 1 the store could not be read, 2 usage error.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { BOT_VERSION, buildLearnReport, checkServerUrl, DEFAULT_PRUNE_DAYS, LEARN_MIN_PRS, type LearnInputRepo, type PrMetrics, type PrOutcomes, renderLearnMarkdown } from "../core/index.ts";
import { BOT_NAME_RE, DirectoryStore, type Store } from "../store/index.ts";
import type { Io } from "./main.ts";

export const LEARN_USAGE = `  review-bot learn report --store <dir> [--repo o/r]... [--name main]
                  [--since <YYYY-MM-DD>] [--min-prs ${LEARN_MIN_PRS}] [--format md|json]
                  [--review-md [o/r=]<file>]... [--prune-days ${DEFAULT_PRUNE_DAYS}]
                  [--server-url https://github.com]
                  The learn job's cluster report (L-4 steps 1-3): finding
                  outcomes clustered by outcome, category, cited rule and
                  place, and missed issues by place, from the store alone;
                  no network. A cluster counts when it spans --min-prs PRs,
                  counting maintainers' replies only (L-8). Each cluster's
                  suggested action is L-4's. With a repository's REVIEW.md
                  (its default branch's), also each line's citations and
                  outcome mix, lines not cited in --prune-days, and a
                  spot-check of recent reviews (L-6). Default: every
                  repository in the store. Markdown (default) or JSON
`;

export const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SINCE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?$/;

export interface LearnDeps {
  env?: Record<string, string | undefined>;
}

/** Every outcome and metrics record of a repository. */
export async function readRepo(store: Store, repo: string): Promise<{ -readonly [K in keyof LearnInputRepo]: LearnInputRepo[K] }> {
  const metrics: PrMetrics[] = [];
  for (const n of await store.listPrMetricsPrs(repo)) {
    const m = await store.getPrMetrics(repo, n);
    if (m !== undefined) metrics.push(m);
  }
  const outcomes: PrOutcomes[] = [];
  for (const n of await store.listOutcomePrs(repo)) {
    const o = await store.getOutcomes(repo, n);
    if (o !== undefined) outcomes.push(o);
  }
  return { repo, metrics, outcomes };
}

export async function runLearnCommand(argv: string[], io: Io, deps: LearnDeps = {}): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "report") return runLearnReport(rest, io, deps);
  io.stderr(`learn: ${sub === undefined ? "a subcommand is required" : `unknown subcommand ${JSON.stringify(sub)}`}\n\n${LEARN_USAGE}`);
  return 2;
}

async function runLearnReport(argv: string[], io: Io, deps: LearnDeps): Promise<number> {
  const env = deps.env ?? process.env;
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        store: { type: "string" },
        repo: { type: "string", multiple: true },
        name: { type: "string" },
        since: { type: "string" },
        "min-prs": { type: "string" },
        format: { type: "string" },
        "server-url": { type: "string" },
        "review-md": { type: "string", multiple: true },
        "prune-days": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`learn report: ${(e as Error).message}\n\n${LEARN_USAGE}`);
    return 2;
  }
  const name = a.name ?? "main";
  const format = a.format ?? "md";
  const problems: string[] = [];
  if (a.store === undefined || a.store === "") problems.push("--store is required");
  for (const repo of a.repo ?? []) if (!REPO_RE.test(repo)) problems.push(`--repo must be owner/name: ${JSON.stringify(repo)}`);
  if (!BOT_NAME_RE.test(name) || /^\.+$/.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  if (a.since !== undefined && (!SINCE_RE.test(a.since) || Number.isNaN(Date.parse(a.since)))) problems.push("--since must be a date, e.g. 2026-11-02, or an ISO time in UTC");
  const minPrs = a["min-prs"] === undefined ? LEARN_MIN_PRS : /^[1-9][0-9]{0,3}$/.test(a["min-prs"]) ? Number(a["min-prs"]) : NaN;
  if (Number.isNaN(minPrs)) problems.push("--min-prs must be a whole number from 1");
  if (format !== "md" && format !== "json") problems.push(`--format must be md or json: ${JSON.stringify(format)}`);
  const pruneDays = a["prune-days"] === undefined ? undefined : /^[1-9][0-9]{0,4}$/.test(a["prune-days"]) ? Number(a["prune-days"]) : NaN;
  if (pruneDays !== undefined && Number.isNaN(pruneDays)) problems.push("--prune-days must be a whole number of days from 1");
  const reviewMd = new Map<string, string>();
  for (const v of a["review-md"] ?? []) {
    const m = /^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)=(.+)$/.exec(v);
    const repo = m?.[1] ?? (a.repo?.length === 1 ? a.repo[0]! : undefined);
    if (repo === undefined) problems.push(`--review-md needs owner/name=<file> unless exactly one --repo is given: ${JSON.stringify(v)}`);
    else if (reviewMd.has(repo)) problems.push(`--review-md given twice for ${repo}`);
    else if (a.repo !== undefined && !a.repo.includes(repo)) problems.push(`--review-md for ${repo}, which is not a --repo`);
    else reviewMd.set(repo, m?.[2] ?? v);
  }
  let serverUrl = "https://github.com";
  try {
    serverUrl = checkServerUrl(a["server-url"] ?? env.GITHUB_SERVER_URL ?? serverUrl);
  } catch (e) {
    problems.push(`--server-url: ${(e as Error).message}`);
  }
  if (problems.length > 0) {
    io.stderr(`learn report: ${problems.join("; ")}\n\n${LEARN_USAGE}`);
    return 2;
  }

  const store = new DirectoryStore(a.store!, name);
  const repos: LearnInputRepo[] = [];
  try {
    for (const repo of a.repo !== undefined ? [...new Set(a.repo)] : await store.listRepos()) {
      const r = await readRepo(store, repo);
      const file = reviewMd.get(repo);
      if (file !== undefined) {
        r.reviewMd = readFileSync(file, "utf8");
        r.records = await store.listRunRecords(repo);
      }
      repos.push(r);
    }
    for (const repo of reviewMd.keys()) if (!repos.some((r) => r.repo === repo)) throw new Error(`--review-md for ${repo}, which has no data in the store`);
  } catch (e) {
    io.stderr(`learn report: ${(e as Error).message}\n`);
    return 1;
  }
  const report = buildLearnReport({
    name,
    toolVersion: BOT_VERSION,
    minPrs,
    ...(a.since !== undefined ? { since: a.since } : {}),
    ...(pruneDays !== undefined ? { pruneDays } : {}),
    repos,
  });
  io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderLearnMarkdown(report, { serverUrl }));
  const above = report.repos.reduce((n, r) => n + r.clusters.filter((c) => c.meetsThreshold).length + r.missed.filter((m) => m.meetsThreshold).length, 0);
  io.stderr(`learn ai-review/${name}: ${repos.length} repositor${repos.length === 1 ? "y" : "ies"}, ${above} cluster(s) at the threshold\n`);
  return 0;
}
