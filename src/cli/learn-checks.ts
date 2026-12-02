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
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { planFixtures, type RunRecord } from "../core/index.ts";
import { GitArchiveSnapshots } from "../platform/index.ts";
import { readFixtures, resolveCommit, TreeCache } from "../learn/trees.ts";
import { buildCheck } from "../learn/check-build.ts";
// hold.ts loads pi only inside piReplayer (F-7).
import { holdScripts, type Replayer, scriptIndex } from "../learn/hold.ts";
import type { Io } from "./main.ts";
import { type LearnDeps, readRepo, REPO_RE } from "./learn.ts";

export const LEARN_CHECKS_USAGE = `  review-bot learn checks --store <dir> [--repo o/r]... [--name main]
                  [--since <YYYY-MM-DD>] [--min-prs ${LEARN_MIN_PRS}] [--format md|json]
                  [--server-url https://github.com] [--repo-dir [o/r=]<clone>]... [--work <dir>]
                  Promotion to checks (L-5, R-6): the saved codemode
                  scripts of the store's runs classed as detectors,
                  one-off searches, other or not replayable (A-6), and each
                  check candidate of the learn report (fixed, mostly
                  mechanizable, 3 PRs) with the scripts that produced its
                  findings. With --repo-dir (a local clone holding the
                  reviewed heads), also fixtures from history (L-5 step 2):
                  the flagged lines at the reviewed head (must flag) and the
                  file at the PR's next reviewed head (must not flag); trees
                  are extracted under --work. --replay: replay each detector
                  script on those trees without a model (pi's codemode,
                  only grep/find/ls, read-only) and say whether it holds:
                  reports every flagged line and none of the fixed ones.
                  No token and no model key is used. --build: from each
                  detector that held, a check proposal (L-5): a check script
                  for the repository's CI with its fixtures and a test that
                  makes it fail on purpose, run in-process on them and over
                  --default-ref (default the clone's HEAD), and the cited
                  REVIEW.md line to delete; stored as learn/checks/<id>.json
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
        "repo-dir": { type: "string", multiple: true },
        work: { type: "string" },
        replay: { type: "boolean" },
        build: { type: "boolean" },
        "default-ref": { type: "string" },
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
  const repoDirs = new Map<string, string>();
  for (const v of a["repo-dir"] ?? []) {
    const m = /^([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)=(.+)$/.exec(v);
    const repo = m?.[1] ?? (a.repo?.length === 1 ? a.repo[0]! : undefined);
    if (repo === undefined) problems.push(`--repo-dir needs owner/name=<dir> unless exactly one --repo is given: ${JSON.stringify(v)}`);
    else repoDirs.set(repo, resolve(m?.[2] ?? v));
  }
  if (a.replay === true && repoDirs.size === 0) problems.push("--replay needs --repo-dir: the scripts run on the fixtures' trees");
  if (a.build === true && a.replay !== true) problems.push("--build needs --replay: a check is built only from a detector that held");
  if (a["default-ref"] !== undefined && (!/^[A-Za-z0-9._/-]+$/.test(a["default-ref"]) || a["default-ref"].startsWith("-"))) problems.push("--default-ref must be a plain ref");
  if (problems.length > 0) {
    io.stderr(`learn checks: ${problems.join("; ")}\n\n${LEARN_CHECKS_USAGE}`);
    return 2;
  }
  const store = new DirectoryStore(a.store!, name);
  const repos: LearnInputRepo[] = [];
  const censuses = new Map<string, ScriptCensus>();
  const records = new Map<string, RunRecord[]>();
  const indexes = new Map<string, ReturnType<typeof scriptIndex>>();
  try {
    for (const repo of a.repo !== undefined ? [...new Set(a.repo)] : await store.listRepos()) {
      repos.push(await readRepo(store, repo));
      const runs = await store.listRunsWithScripts(repo);
      censuses.set(repo, scriptCensus(runs));
      records.set(repo, runs.map((r) => r.record));
      indexes.set(repo, scriptIndex(runs));
    }
  } catch (e) {
    io.stderr(`learn checks: ${(e as Error).message}\n`);
    return 1;
  }
  const learn = buildLearnReport({ name, toolVersion: BOT_VERSION, minPrs, ...(a.since !== undefined ? { since: a.since } : {}), repos });
  const report = buildLearnChecks(learn, censuses);
  // L-5 step 2: fixtures from the clone's trees.
  const work = resolve(a.work ?? mkdtempSync(join(tmpdir(), "review-bot-checks-")));
  let replay: Replayer | undefined;
  for (const r of report.repos) {
    const dir = repoDirs.get(r.repo);
    if (dir === undefined) continue;
    const trees = new TreeCache(new GitArchiveSnapshots(dir), join(work, ...r.repo.split("/"), "trees"));
    const clusters = learn.repos.find((x) => x.repo === r.repo)!.clusters;
    const mainSha = a.build === true ? await resolveCommit(dir, a["default-ref"] ?? "HEAD") : undefined;
    for (const c of r.candidates) {
      const cluster = clusters.find((x) => x.id === c.id)!;
      c.fixtures = await readFixtures(planFixtures(cluster.listed, records.get(r.repo) ?? []), trees);
      // R-6 step 3: the detector scripts replayed on the fixtures. pi is loaded only here (F-7).
      if (a.replay === true) {
        replay ??= await (deps.replayer ?? (await import("../learn/hold.ts")).piReplayer)();
        c.holds = await holdScripts({ candidate: c, fixtures: c.fixtures, scripts: indexes.get(r.repo)!, trees, replay });
      }
      // R-6 step 4: a check proposal from each detector that held, into the store.
      if (mainSha !== undefined) {
        c.checks = [];
        for (const hold of (c.holds ?? []).filter((h) => h.holds)) {
          const first = r.census.scripts.find((s) => s.runId === hold.scripts[0]!.runId && s.scriptId === hold.scripts[0]!.scriptId)!;
          const p = await buildCheck({ repo: r.repo, name, toolVersion: BOT_VERSION, generatedAt: report.generatedAt, candidate: c, hold, greps: first.greps, fixtures: c.fixtures, trees, mainSha });
          await store.putCheckProposal(p);
          c.checks.push({ id: p.id, status: p.status, ...(p.detail === undefined ? {} : { detail: p.detail }), defaultBranchHits: p.results.defaultBranch.hitCount, deletesLine: p.reviewMd.delete !== undefined });
        }
      }
    }
  }
  io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderLearnChecksMarkdown(report, { serverUrl }));
  io.stderr(`learn checks ai-review/${name}: ${report.repos.reduce((n, r) => n + r.candidates.length, 0)} check candidate(s)\n`);
  return 0;
}
