/**
 * `review-bot console` (R-8 step 3): the review console as static pages,
 * rebuilt from the store alone. No network, no token, no clock: the same
 * store gives the same files. It writes only the output directory, which
 * must be empty or absent.
 *
 * Exit codes: 0 written, 1 the store could not be read or the output not
 * written, 2 usage error.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { BOT_VERSION, buildConsole, type PrMetrics, type PrOutcomes, renderConsolePages, type RunRecord } from "../core/index.ts";
import { BOT_NAME_RE, DirectoryStore } from "../store/index.ts";
import type { Io } from "./main.ts";

export const CONSOLE_USAGE = `  review-bot console --store <dir> --out <dir> [--repo o/r]... [--name main]
                  [--since <YYYY-MM-DD>]
                  The review console (R-8): static pages, read-only, from
                  the store alone: per repository every table of the Loop A
                  report and the auto-merge shadow table, per PR its runs,
                  findings, verdicts and timeline. Writes index.html, the
                  repos/<owner>/<name>/ pages and console.json into --out
                  (empty or absent). No network, no token, no script in the
                  pages. --since limits the report's weeks, not the PRs
`;

const REPO_RE = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;
const SINCE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?$/;

export async function runConsoleCommand(argv: string[], io: Io): Promise<number> {
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: { store: { type: "string" }, out: { type: "string" }, repo: { type: "string", multiple: true }, name: { type: "string" }, since: { type: "string" } },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`console: ${(e as Error).message}\n\n${CONSOLE_USAGE}`);
    return 2;
  }
  const name = a.name ?? "main";
  const problems: string[] = [];
  if (a.store === undefined || a.store === "") problems.push("--store is required");
  if (a.out === undefined || a.out === "") problems.push("--out is required");
  for (const repo of a.repo ?? []) if (!REPO_RE.test(repo)) problems.push(`--repo must be owner/name: ${JSON.stringify(repo)}`);
  if (!BOT_NAME_RE.test(name) || /^\.+$/.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  if (a.since !== undefined && (!SINCE_RE.test(a.since) || Number.isNaN(Date.parse(a.since)))) problems.push("--since must be a date, e.g. 2026-11-02, or an ISO time in UTC");
  if (problems.length > 0) {
    io.stderr(`console: ${problems.join("; ")}\n\n${CONSOLE_USAGE}`);
    return 2;
  }
  const out = resolve(a.out!);
  if (existsSync(out) && readdirSync(out).length > 0) {
    io.stderr(`console: ${out} is not empty\n`);
    return 1;
  }

  const store = new DirectoryStore(a.store!, name);
  const repos: Array<{ repo: string; metrics: PrMetrics[]; outcomes: PrOutcomes[]; records: RunRecord[] }> = [];
  try {
    for (const repo of a.repo !== undefined ? [...new Set(a.repo)] : await store.listRepos()) {
      if (!REPO_RE.test(repo)) throw new Error(`the store has a repository that is not owner/name: ${JSON.stringify(repo)}`);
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
      repos.push({ repo, metrics, outcomes, records: await store.listRunRecords(repo) });
    }
  } catch (e) {
    io.stderr(`console: ${(e as Error).message}\n`);
    return 1;
  }
  const data = buildConsole({ name, toolVersion: BOT_VERSION, ...(a.since === undefined ? {} : { since: a.since }), repos });
  const pages = renderConsolePages(data);
  try {
    for (const [path, html] of pages) {
      const file = join(out, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, html, { flag: "wx" });
    }
    writeFileSync(join(out, "console.json"), `${JSON.stringify(data, null, 2)}\n`, { flag: "wx" });
  } catch (e) {
    io.stderr(`console: ${(e as Error).message}\n`);
    return 1;
  }
  const prs = data.repos.reduce((n, r) => n + r.prs.length, 0);
  io.stderr(`console ai-review/${name}: ${data.repos.length} repositor${data.repos.length === 1 ? "y" : "ies"}, ${prs} PR(s), ${pages.size} page(s) in ${out}\n`);
  return 0;
}
