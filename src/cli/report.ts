/**
 * `review-bot report` (R-3 step 4, E-3, O-1 "Aggregates"): the Loop A report,
 * weekly aggregates per repository, rebuilt from the store alone. No network,
 * no token, no clock: the same store gives the same output. The learn job
 * posts the Markdown to its report issue (L-1, L-4); the JSON is for any
 * notebook or dashboard.
 *
 * Exit codes: 0 written, 1 the store could not be read, 2 usage error.
 */
import { parseArgs } from "node:util";
import { BOT_VERSION, buildReport, type PrMetrics, type PrOutcomes, renderReportMarkdown } from "../core/index.ts";
import { BOT_NAME_RE, DirectoryStore } from "../store/index.ts";
import type { Io } from "./main.ts";

export const REPORT_USAGE = `  review-bot report --store <dir> [--repo o/r]... [--name main]
                  [--since <YYYY-MM-DD>] [--format md|json]
                  The Loop A report (E-3): weekly outcome shares, rounds to
                  pass, cost, missed findings and timings per repository,
                  from the store's metrics and outcome records alone; no
                  network. Default: every repository in the store. Weeks are
                  ISO weeks of the PR's merge or close; --since starts at the
                  Monday of its week. Markdown (default) or JSON on stdout
`;

const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SINCE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?$/;

export async function runReportCommand(argv: string[], io: Io): Promise<number> {
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        store: { type: "string" },
        repo: { type: "string", multiple: true },
        name: { type: "string" },
        since: { type: "string" },
        format: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`report: ${(e as Error).message}\n\n${REPORT_USAGE}`);
    return 2;
  }
  const name = a.name ?? "main";
  const format = a.format ?? "md";
  const problems: string[] = [];
  if (a.store === undefined || a.store === "") problems.push("--store is required");
  for (const repo of a.repo ?? []) if (!REPO_RE.test(repo)) problems.push(`--repo must be owner/name: ${JSON.stringify(repo)}`);
  if (!BOT_NAME_RE.test(name) || /^\.+$/.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  if (a.since !== undefined && (!SINCE_RE.test(a.since) || Number.isNaN(Date.parse(a.since)))) problems.push("--since must be a date, e.g. 2026-11-02, or an ISO time in UTC");
  if (format !== "md" && format !== "json") problems.push(`--format must be md or json: ${JSON.stringify(format)}`);
  if (problems.length > 0) {
    io.stderr(`report: ${problems.join("; ")}\n\n${REPORT_USAGE}`);
    return 2;
  }

  const store = new DirectoryStore(a.store!, name);
  const repos: Array<{ repo: string; metrics: PrMetrics[]; outcomes: PrOutcomes[] }> = [];
  try {
    for (const repo of a.repo !== undefined ? [...new Set(a.repo)] : await store.listRepos()) {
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
      repos.push({ repo, metrics, outcomes });
    }
  } catch (e) {
    io.stderr(`report: ${(e as Error).message}\n`);
    return 1;
  }
  const report = buildReport({ name, toolVersion: BOT_VERSION, ...(a.since !== undefined ? { since: a.since } : {}), repos });
  io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderReportMarkdown(report));
  io.stderr(`report ai-review/${name}: ${repos.length} repositor${repos.length === 1 ? "y" : "ies"}, ${repos.reduce((n, r) => n + r.metrics.length, 0)} PR metrics record(s)\n`);
  return 0;
}
