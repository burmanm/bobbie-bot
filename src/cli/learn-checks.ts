/**
 * `review-bot learn checks` (R-6; A-6, L-5): promotion to deterministic
 * checks. From the store: the census of saved scripts and each check
 * candidate of the learn report with the scripts behind it.
 *
 * Exit codes: 0 done, 1 the store could not be read, 2 usage error.
 */
import { parseArgs } from "node:util";
import { BOT_VERSION, buildLearnChecks, buildLearnReport, checkServerUrl, LEARN_MIN_PRS, type LearnInputRepo, renderLearnChecksMarkdown, type ScriptCensus, scriptCensus } from "../core/index.ts";
import { BOT_NAME_RE, DirectoryStore } from "../store/index.ts";
import type { Io } from "./main.ts";
import { type LearnDeps, readRepo, REPO_RE } from "./learn.ts";

export const LEARN_CHECKS_USAGE = `  review-bot learn checks --store <dir> [--repo o/r]... [--name main]
                  [--since <YYYY-MM-DD>] [--min-prs ${LEARN_MIN_PRS}] [--format md|json]
                  [--server-url https://github.com]
                  Promotion to checks (L-5, R-6): the saved codemode
                  scripts of the store's runs classed as detectors,
                  one-off searches, other or not replayable (A-6), and each
                  check candidate of the learn report (fixed, mostly
                  mechanizable, 3 PRs) with the scripts that produced its
                  findings. From the store alone; nothing is run
`;

const SINCE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?$/;

export async function runLearnChecks(argv: string[], io: Io, deps: LearnDeps): Promise<number> {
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
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`learn checks: ${(e as Error).message}\n\n${LEARN_CHECKS_USAGE}`);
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
  let serverUrl = "https://github.com";
  try {
    serverUrl = checkServerUrl(a["server-url"] ?? env.GITHUB_SERVER_URL ?? serverUrl);
  } catch (e) {
    problems.push(`--server-url: ${(e as Error).message}`);
  }
  if (problems.length > 0) {
    io.stderr(`learn checks: ${problems.join("; ")}\n\n${LEARN_CHECKS_USAGE}`);
    return 2;
  }
  const store = new DirectoryStore(a.store!, name);
  const repos: LearnInputRepo[] = [];
  const censuses = new Map<string, ScriptCensus>();
  try {
    for (const repo of a.repo !== undefined ? [...new Set(a.repo)] : await store.listRepos()) {
      repos.push(await readRepo(store, repo));
      censuses.set(repo, scriptCensus(await store.listRunsWithScripts(repo)));
    }
  } catch (e) {
    io.stderr(`learn checks: ${(e as Error).message}\n`);
    return 1;
  }
  const learn = buildLearnReport({ name, toolVersion: BOT_VERSION, minPrs, ...(a.since !== undefined ? { since: a.since } : {}), repos });
  const report = buildLearnChecks(learn, censuses);
  io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderLearnChecksMarkdown(report, { serverUrl }));
  io.stderr(`learn checks ai-review/${name}: ${report.repos.reduce((n, r) => n + r.candidates.length, 0)} check candidate(s)\n`);
  return 0;
}
