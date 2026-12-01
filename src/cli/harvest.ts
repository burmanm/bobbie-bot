/**
 * `review-bot harvest` (A-7, O-2): copy this reviewer's run records out of
 * the repository's workflow artifacts into the store, and store each PR's
 * finding outcomes (L-2). No model; nothing is posted; nothing from a PR or
 * an artifact is executed.
 *
 * The token (GH_TOKEN, else GITHUB_TOKEN) needs `actions: read` and
 * `pull-requests: read` on the repository. The store is a directory, the
 * working tree of the reports repository; the workflow commits it.
 *
 * Exit codes: 0 harvested, 1 harvested with failures left for the next run
 * (listed), 2 usage error.
 */
import { parseArgs } from "node:util";
import { DEFAULT_REVIEW_WORKFLOW, harvest } from "../learn/harvest.ts";
import { GitHubHarvestSource } from "../learn/github-source.ts";
import { type FetchLike, gitHubClientFromEnv } from "../platform/github-client.ts";
import { BOT_NAME_RE, DirectoryStore } from "../store/index.ts";
import type { Io } from "./main.ts";

export const HARVEST_USAGE = `  review-bot harvest --store <dir> [--repo o/r] [--name main]
                  [--workflow ${DEFAULT_REVIEW_WORKFLOW}] [--since <ISO time>] [--pr N]...
                  Copy run records from the review workflow's artifacts into
                  the store directory and store each PR's finding outcomes
                  (A-7, L-2). Token in GH_TOKEN or GITHUB_TOKEN with
                  actions: read and pull-requests: read
`;

export interface HarvestDeps {
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  now?: () => Date;
}

const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const WORKFLOW_RE = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export async function runHarvestCommand(argv: string[], io: Io, deps: HarvestDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        store: { type: "string" },
        repo: { type: "string" },
        name: { type: "string" },
        workflow: { type: "string" },
        since: { type: "string" },
        pr: { type: "string", multiple: true },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`harvest: ${(e as Error).message}\n\n${HARVEST_USAGE}`);
    return 2;
  }
  const repo = a.repo ?? env.GITHUB_REPOSITORY ?? "";
  const name = a.name ?? "main";
  const workflow = a.workflow ?? DEFAULT_REVIEW_WORKFLOW;
  const problems: string[] = [];
  if (a.store === undefined || a.store === "") problems.push("--store is required");
  if (!REPO_RE.test(repo)) problems.push(`--repo must be owner/name: ${JSON.stringify(repo)}`);
  if (!BOT_NAME_RE.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  if (!WORKFLOW_RE.test(workflow)) problems.push(`--workflow must be a file in .github/workflows: ${JSON.stringify(workflow)}`);
  if (a.since !== undefined && !ISO_RE.test(a.since)) problems.push(`--since must be an ISO time in UTC, e.g. 2026-11-01T00:00:00Z`);
  const prs = (a.pr ?? []).map((p) => (/^[1-9][0-9]{0,9}$/.test(p) ? Number(p) : NaN));
  if (prs.some((n) => Number.isNaN(n))) problems.push("--pr must be a PR number");
  if (problems.length > 0) {
    io.stderr(`harvest: ${problems.join("; ")}\n\n${HARVEST_USAGE}`);
    return 2;
  }

  let client;
  try {
    client = gitHubClientFromEnv(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), log: (l) => io.stderr(`${l}\n`) });
  } catch (e) {
    io.stderr(`harvest: ${(e as Error).message}\n`);
    return 2;
  }
  const report = await harvest({
    repo,
    name,
    store: new DirectoryStore(a.store!, name),
    source: new GitHubHarvestSource(client, repo),
    workflowPath: workflow,
    ...(a.since !== undefined ? { since: a.since } : {}),
    ...(prs.length > 0 ? { prs } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    log: (l) => io.stderr(`${l}\n`),
  });
  for (const r of report.artifacts.refused) io.stderr(`refused artifact ${r.name}: ${r.reason}\n`);
  for (const e of report.errors) io.stderr(`failed: ${e}\n`);
  io.stderr(
    `harvest ${repo} ai-review/${name}: ${report.artifacts.harvested} of ${report.artifacts.listed} artifact(s), ${report.records.stored} new record(s), ` +
      `${report.prs.filter((p) => p.changed).length} of ${report.prs.length} PR(s) with changed outcomes, ${report.state.openPrs.length} open\n`,
  );
  io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  return report.errors.length === 0 ? 0 : 1;
}
