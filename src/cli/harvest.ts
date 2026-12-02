/**
 * `review-bot harvest` (A-7, O-2): copy this reviewer's run records out of
 * each repository's workflow artifacts into the store, and store each PR's
 * finding outcomes (L-2). No model; nothing is posted; nothing from a PR or
 * an artifact is executed.
 *
 * Runs in a repository's own workflow (one `--repo`, the Actions token), in
 * the reports repository's workflow (several, an App token), or on a
 * workstation (several, the user's token). The token (GH_TOKEN, else
 * GITHUB_TOKEN) needs `actions: read` and `pull-requests: read` on each
 * repository. The client is read-only, so a user's token is accepted (C-5).
 * The store is a directory, for example the working tree of the reports
 * repository; the caller commits it.
 *
 * Exit codes: 0 harvested, 1 harvested with failures left for the next run
 * (listed), 2 usage error.
 */
import { parseArgs } from "node:util";
import { DEFAULT_HUMAN_LABEL, type HarvestHealth } from "../core/index.ts";
import { DEFAULT_REVIEW_WORKFLOW, type HarvestReport, harvest } from "../learn/harvest.ts";
import { GitHubHarvestSource } from "../learn/github-source.ts";
import { type FetchLike, gitHubClientFromEnv } from "../platform/github-client.ts";
import { BOT_NAME_RE, DirectoryStore } from "../store/index.ts";
import type { Io } from "./main.ts";
import { runMetricsCommand } from "./metrics.ts";

export const HARVEST_USAGE = `  review-bot harvest --store <dir> [--repo o/r]... [--name main]
                  [--workflow ${DEFAULT_REVIEW_WORKFLOW}] [--since <ISO time>] [--pr N]...
                  [--human-label ${DEFAULT_HUMAN_LABEL}] [--metrics-out <file.prom>]
                  Copy run records from the review workflow's artifacts into
                  the store directory and store each PR's finding outcomes
                  and metrics record (A-7, L-2, O-1), for each --repo
                  (default GITHUB_REPOSITORY). --human-label: the label that
                  hands a PR to people, for the timings (Q-18).
                  --pr needs exactly one repository. Token in GH_TOKEN or
                  GITHUB_TOKEN with actions: read and pull-requests: read;
                  only reads, so a user's token works (GH_TOKEN=$(gh auth token)).
                  --metrics-out: after the store write, the O-5 series of
                  every repository in the store as OpenMetrics, with this
                  run's harvest-health gauges (review-bot metrics, R-7)
`;

export interface HarvestDeps {
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  now?: () => Date;
}

const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const WORKFLOW_RE = /^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/;
/** A GitHub label name as the workflows pass it: printable, no leading space, at most 50 characters. */
const LABEL_RE = /^[^\s\u0000-\u001f\u007f][^\u0000-\u001f\u007f]{0,49}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export async function runHarvestCommand(argv: string[], io: Io, deps: HarvestDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        store: { type: "string" },
        repo: { type: "string", multiple: true },
        name: { type: "string" },
        workflow: { type: "string" },
        since: { type: "string" },
        pr: { type: "string", multiple: true },
        "human-label": { type: "string" },
        "metrics-out": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`harvest: ${(e as Error).message}\n\n${HARVEST_USAGE}`);
    return 2;
  }
  const repos = [...new Set(a.repo ?? (env.GITHUB_REPOSITORY ? [env.GITHUB_REPOSITORY] : []))];
  const name = a.name ?? "main";
  const workflow = a.workflow ?? DEFAULT_REVIEW_WORKFLOW;
  const problems: string[] = [];
  if (a.store === undefined || a.store === "") problems.push("--store is required");
  if (repos.length === 0) problems.push("--repo is required outside Actions");
  for (const repo of repos) if (!REPO_RE.test(repo)) problems.push(`--repo must be owner/name: ${JSON.stringify(repo)}`);
  if (!BOT_NAME_RE.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  if (!WORKFLOW_RE.test(workflow)) problems.push(`--workflow must be a file in .github/workflows: ${JSON.stringify(workflow)}`);
  if (a.since !== undefined && !ISO_RE.test(a.since)) problems.push(`--since must be an ISO time in UTC, e.g. 2026-11-01T00:00:00Z`);
  const prs = (a.pr ?? []).map((p) => (/^[1-9][0-9]{0,9}$/.test(p) ? Number(p) : NaN));
  if (prs.some((n) => Number.isNaN(n))) problems.push("--pr must be a PR number");
  if (prs.length > 0 && repos.length > 1) problems.push("--pr needs exactly one --repo");
  const humanLabel = a["human-label"];
  if (humanLabel !== undefined && !LABEL_RE.test(humanLabel)) problems.push(`invalid --human-label: ${JSON.stringify(humanLabel)}`);
  if (problems.length > 0) {
    io.stderr(`harvest: ${problems.join("; ")}\n\n${HARVEST_USAGE}`);
    return 2;
  }

  let client;
  try {
    client = gitHubClientFromEnv(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), log: (l) => io.stderr(`${l}\n`), readOnly: true });
  } catch (e) {
    io.stderr(`harvest: ${(e as Error).message}\n`);
    return 2;
  }
  const store = new DirectoryStore(a.store!, name);
  const reports: Array<{ repo: string } & Partial<HarvestReport> & { errors: string[] }> = [];
  const now = deps.now ?? (() => new Date());
  const health: HarvestHealth[] = [];
  for (const repo of repos) {
    const startedAt = now();
    const started = performance.now();
    const note = (refused: number, errors: number) =>
      health.push({
        repo,
        lastRunAt: startedAt.toISOString(),
        ...(errors === 0 ? { lastSuccessAt: startedAt.toISOString() } : {}),
        durationMs: Math.round(performance.now() - started),
        refusedArtifacts: refused,
        errors,
      });
    let report: HarvestReport;
    try {
      report = await harvest({
        repo,
        name,
        store,
        source: new GitHubHarvestSource(client, repo),
        workflowPath: workflow,
        ...(a.since !== undefined ? { since: a.since } : {}),
        ...(prs.length > 0 ? { prs } : {}),
        ...(humanLabel !== undefined ? { humanLabel } : {}),
        ...(deps.now ? { now: deps.now } : {}),
        log: (l) => io.stderr(`${l}\n`),
      });
    } catch (e) {
      // One repository that cannot be read (no access, no such repository)
      // does not stop the others; its cursor is unchanged.
      const msg = e instanceof Error ? e.message : String(e);
      io.stderr(`harvest ${repo}: failed: ${msg}\n`);
      reports.push({ repo, errors: [msg] });
      note(0, 1);
      continue;
    }
    note(report.artifacts.refused.length, report.errors.length);
    for (const r of report.artifacts.refused) io.stderr(`${repo}: refused artifact ${r.name}: ${r.reason}\n`);
    for (const e of report.errors) io.stderr(`${repo}: failed: ${e}\n`);
    io.stderr(
      `harvest ${repo} ai-review/${name}: ${report.artifacts.harvested} of ${report.artifacts.listed} artifact(s), ${report.records.stored} new record(s), ` +
        `${report.prs.filter((p) => p.changed).length} of ${report.prs.length} PR(s) with changed outcomes or metrics, ${report.state.openPrs.length} open\n`,
    );
    reports.push({ repo, ...report });
  }
  io.stdout(`${JSON.stringify({ repos: reports }, null, 2)}\n`);
  let exported = true;
  if (a["metrics-out"] !== undefined) {
    // O-2 point 4: after the store write, from the store; the harvest's own figures only it knows (O-5).
    const code = await runMetricsCommand(["--store", a.store!, "--name", name, "--out", a["metrics-out"]], io, { harvest: health });
    exported = code === 0;
  }
  return reports.every((r) => r.errors.length === 0) && exported ? 0 : 1;
}
