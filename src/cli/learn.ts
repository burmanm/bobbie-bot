/**
 * `review-bot learn` (R-5, L-1, L-4, L-6, L-8): the learn job.
 *
 *   learn report   the deterministic part (L-4 steps 1–3): clusters of
 *                  finding outcomes and missed issues from the store alone,
 *                  as Markdown or JSON. No network, no token, no clock.
 *
 * Exit codes: 0 done, 1 the store could not be read, 2 usage error.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentStep, ModelRef, Script } from "../agent/index.ts";
import { agentDirStepOptions, loadAgentDir } from "../pipeline/agent-dir.ts";
import { parseModelSpec } from "../pipeline/agent-settings.ts";
import { parseArgs } from "node:util";
import {
  BOT_VERSION,
  buildLearnReport,
  buildReport,
  checkServerUrl,
  DEFAULT_PRUNE_DAYS,
  LEARN_MIN_PRS,
  type LearnInputRepo,
  learnIssueTitle,
  learnReportFor,
  MAX_ISSUE_BODY,
  type PrMetrics,
  type PrOutcomes,
  renderLearnIssue,
  renderLearnMarkdown,
  renderReportMarkdown,
  type RulesLevel,
  rulesProposalTarget,
} from "../core/index.ts";
import { listLabelled, proposalStats, readReviewMd, upsertReportIssue } from "../learn/learn-github.ts";
import { DEFAULT_LEARNER_LIMITS, DEFAULT_MAX_DRAFTS, draftProposals } from "../learn/draft.ts";
// validate.ts loads the replay and with it pi: imported when `validate` runs (F-7).
import type { ValidateOptions } from "../learn/validate.ts";
import { DEFAULT_MAX_OPEN, type ProposeResult, proposeForRepo } from "../learn/propose.ts";
import { readVariants, VariantsError } from "../eval/variants.ts";
import { tmpdir } from "node:os";
import { type FetchLike, type GitHubClient, gitHubClientFromEnv } from "../platform/github-client.ts";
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
                  repository in the store. Markdown (default) or JSON.
                  --from-github: also read each repository's REVIEW.md
                  (default branch) and its learn PRs (L-8), read-only, with
                  GH_TOKEN (contents: read, issues: read). --out <dir>:
                  write <dir>/<owner>/<repo>/<name>/ learn.json, learn.md,
                  report.json (Loop A) and issue.md instead of stdout.
                  --rules-repo o/rules: the organization's rules repository
                  (R-9), named as where shared lessons land: the same kind
                  of comment at the threshold in two or more repositories
                  (L-3 level 5), listed with or without it
  review-bot learn draft --store <dir> --repo o/r (--review-md <file> | --from-github)
                  (--model <provider/id> | --script <file>) [--agent-dir <dir>]
                  [--max-drafts ${DEFAULT_MAX_DRAFTS}] [--max-cost 0.5] [--name main] [--since] [--min-prs]
                  [--rules-repo o/rules --target org|repo]
                  The optional learner role (L-4 steps 4-5): for each
                  cluster at the threshold whose action is a REVIEW.md line,
                  one model step proposes one list item to add, replace or
                  delete; code checks it applies and stores the proposal in
                  the store (learn/proposals/<cluster id>.json). A cluster
                  with a proposal is not drafted again, unless that one was
                  refused. The model gets no tools but submit_proposal, and
                  never decides what is merged (Q-7). No default model (P-4).
                  --target (R-9): edit the rules repository's org/REVIEW.md
                  or repos/<r>/REVIEW.md instead (--review-md is then a copy
                  of that file; --from-github reads it from --rules-repo).
                  With --rules-repo and --from-github alone, a repository
                  with no REVIEW.md of its own is drafted against its
                  central repos/<r>/REVIEW.md
  review-bot learn validate --store <dir> --repo o/r --proposal <id>
                  (--knowledge-dir <dir> | --rules-dir <dir> [--rules-ref o/rules@sha])
                  --variants <file> --out <dir> [--runs 3]
                  [--runs-dir <dir>] [--modcache <dir>] [--repo-dir o/r=<dir>] [--name main]
                  Validation by replay (L-4 step 6): the proposal's source
                  PRs replayed as in eval, with --knowledge-dir's REVIEW.md
                  (the one drafted against; AGENTS.md and .review/ copied
                  too) as variant baseline and the edited one as candidate.
                  --variants: one variant (both sides) or two, for the
                  models (P-4). Pass when the unwanted findings go and no
                  fixed one is lost, or the missed issue is found in most
                  runs; fail or inconclusive otherwise. The verdict goes
                  into the proposal; corpus, eval report and verdict into
                  --out. Reads PRs with gh, like eval. A proposal for the
                  rules repository (R-9) takes --rules-dir, a clone of it at
                  the commit drafted against, instead of --knowledge-dir
  review-bot learn propose --store <dir> [--repo o/r]... [--name main] [--max-open ${DEFAULT_MAX_OPEN}]
                  [--server-url https://github.com] [--rules-repo o/rules]
                  L-4 step 7: each proposal validated by a replay with a
                  real model becomes a PR from agent/review-learn/<id> to
                  the default branch, labelled agent/review-learn, with the
                  evidence and the replay's verdict. Not when a labelled PR
                  or issue already carries it (open, merged or closed: a
                  rejected proposal does not come back), not over
                  --max-open open learn PRs, not when REVIEW.md changed
                  since drafting (L-8). Ready check proposals (learn checks
                  --build) become PRs the same way, under the same budget:
                  the check, its fixtures and test added, the REVIEW.md line
                  it replaces removed (L-5). GH_TOKEN: an App installation token
                  with contents: write, pull-requests: write, issues: write
                  on the repository (C-5); user tokens are refused
  review-bot learn publish --dir <dir> --issue-repo o/r [--name main]
                  Post each issue.md under --dir (from learn report --out)
                  as that repository's report issue in --issue-repo,
                  labelled agent/review-learn: created once, then edited in
                  place. GH_TOKEN: the Actions GITHUB_TOKEN or an App token
                  with issues: write there (C-5)
`;

export const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SINCE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?$/;

export interface LearnDeps {
  env?: Record<string, string | undefined>;
  fetch?: FetchLike;
  signal?: AbortSignal;
  /** Tests: the replayer of `checks --replay` (default pi's, without a model). */
  replayer?: () => Promise<import("../learn/hold.ts").Replayer>;
  /** Tests: how `validate` reads a case and a merge base (default: GitHub through `gh`). */
  validate?: Pick<ValidateOptions, "source" | "resolveBase" | "now">;
}

/** The report issue's body in a repository's output directory. */
export const ISSUE_FILE = "issue.md";
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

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
  if (sub === "publish") return runLearnPublish(rest, io, deps);
  if (sub === "draft") return runLearnDraft(rest, io, deps);
  if (sub === "validate") return runLearnValidate(rest, io, deps);
  if (sub === "propose") return runLearnPropose(rest, io, deps);
  if (sub === "checks") return (await import("./learn-checks.ts")).runLearnChecks(rest, io, deps);
  io.stderr(`learn: ${sub === undefined ? "a subcommand is required" : `unknown subcommand ${JSON.stringify(sub)}`}\n\n${LEARN_USAGE}${(await import("./learn-checks.ts")).LEARN_CHECKS_USAGE}`);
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
        "from-github": { type: "boolean" },
        "rules-repo": { type: "string" },
        out: { type: "string" },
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
  if (a["rules-repo"] !== undefined && !REPO_RE.test(a["rules-repo"])) problems.push(`--rules-repo must be owner/name: ${JSON.stringify(a["rules-repo"])}`);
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

  let client: GitHubClient | undefined;
  if (a["from-github"] === true) {
    try {
      client = gitHubClientFromEnv(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), log: (l) => io.stderr(`${l}\n`), readOnly: true });
    } catch (e) {
      io.stderr(`learn report: ${(e as Error).message}\n`);
      return 2;
    }
  }

  const store = new DirectoryStore(a.store!, name);
  const repos: LearnInputRepo[] = [];
  const failed: string[] = [];
  try {
    for (const repo of a.repo !== undefined ? [...new Set(a.repo)] : await store.listRepos()) {
      const r = await readRepo(store, repo);
      const file = reviewMd.get(repo);
      if (file !== undefined) r.reviewMd = readFileSync(file, "utf8");
      if (client !== undefined) {
        // One repository that cannot be read does not stop the others (as harvest).
        try {
          if (file === undefined) {
            const at = await readReviewMd(client, repo);
            if (at.text !== undefined) r.reviewMd = at.text;
            io.stderr(`learn ${repo}: ${at.text === undefined ? "no REVIEW.md" : "REVIEW.md"} at ${at.branch}@${at.commit.slice(0, 12)}\n`);
          }
          r.proposals = proposalStats(await listLabelled(client, repo));
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          io.stderr(`learn ${repo}: failed: ${msg}\n`);
          failed.push(repo);
        }
      }
      if (r.reviewMd !== undefined) r.records = await store.listRunRecords(repo);
      repos.push(r);
    }
    for (const repo of reviewMd.keys()) if (!repos.some((r) => r.repo === repo)) throw new Error(`--review-md for ${repo}, which has no data in the store`);
  } catch (e) {
    io.stderr(`learn report: ${(e as Error).message}\n`);
    return 1;
  }
  const since = a.since !== undefined ? { since: a.since } : {};
  const report = buildLearnReport({
    name,
    toolVersion: BOT_VERSION,
    minPrs,
    ...since,
    ...(pruneDays !== undefined ? { pruneDays } : {}),
    ...(a["rules-repo"] !== undefined ? { rulesRepo: a["rules-repo"] } : {}),
    repos,
  });
  const above = report.repos.reduce((n, r) => n + r.clusters.filter((c) => c.meetsThreshold).length + r.missed.filter((m) => m.meetsThreshold).length, 0);
  io.stderr(`learn ai-review/${name}: ${repos.length} repositor${repos.length === 1 ? "y" : "ies"}, ${above} cluster(s) at the threshold, ${report.shared?.length ?? 0} shared lesson(s)\n`);

  if (a.out === undefined) {
    io.stdout(format === "json" ? `${JSON.stringify(report, null, 2)}\n` : renderLearnMarkdown(report, { serverUrl }));
    return failed.length === 0 ? 0 : 1;
  }
  // One directory per repository: its learn report, its Loop A report, and the issue body (L-1).
  const written: Array<{ repo: string; dir: string }> = [];
  for (const r of repos) {
    // A repository whose GitHub read failed is not written: its report would
    // lack the REVIEW.md and learn-PR sections without saying so, and the
    // publish job would overwrite its last complete issue with it.
    if (failed.includes(r.repo)) continue;
    const dir = join(a.out, ...r.repo.split("/"), name);
    mkdirSync(dir, { recursive: true });
    const one = learnReportFor(report, r.repo);
    const loop = buildReport({ name, toolVersion: BOT_VERSION, ...since, repos: [{ repo: r.repo, metrics: r.metrics, outcomes: r.outcomes }] });
    const loopMarkdown = renderReportMarkdown(loop);
    const issue = renderLearnIssue(report, r.repo, { serverUrl, loopMarkdown, fullReportAt: `review-bot-learn/${r.repo}/${name}/learn.md` });
    writeFileSync(join(dir, "learn.json"), `${JSON.stringify(one, null, 2)}\n`);
    writeFileSync(join(dir, "learn.md"), `${renderLearnMarkdown(one, { serverUrl }).trimEnd()}\n\n---\n\n${loopMarkdown}`);
    writeFileSync(join(dir, "report.json"), `${JSON.stringify(loop, null, 2)}\n`);
    writeFileSync(join(dir, ISSUE_FILE), issue.body);
    written.push({ repo: r.repo, dir });
  }
  io.stdout(`${JSON.stringify({ written, failed }, null, 2)}\n`);
  return failed.length === 0 ? 0 : 1;
}

async function runLearnPublish(argv: string[], io: Io, deps: LearnDeps): Promise<number> {
  const env = deps.env ?? process.env;
  let a;
  try {
    a = parseArgs({ args: argv, options: { dir: { type: "string" }, "issue-repo": { type: "string" }, name: { type: "string" } }, strict: true, allowPositionals: false }).values;
  } catch (e) {
    io.stderr(`learn publish: ${(e as Error).message}\n\n${LEARN_USAGE}`);
    return 2;
  }
  const name = a.name ?? "main";
  const issueRepo = a["issue-repo"] ?? env.GITHUB_REPOSITORY;
  const problems: string[] = [];
  if (a.dir === undefined || a.dir === "") problems.push("--dir is required");
  if (issueRepo === undefined || !REPO_RE.test(issueRepo)) problems.push(`--issue-repo must be owner/name: ${JSON.stringify(issueRepo ?? "")}`);
  if (!BOT_NAME_RE.test(name) || /^\.+$/.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  if (problems.length > 0) {
    io.stderr(`learn publish: ${problems.join("; ")}\n\n${LEARN_USAGE}`);
    return 2;
  }
  let client: GitHubClient;
  try {
    client = gitHubClientFromEnv(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), log: (l) => io.stderr(`${l}\n`) });
  } catch (e) {
    io.stderr(`learn publish: ${(e as Error).message}\n`);
    return 2;
  }
  // <dir>/<owner>/<repo>/<name>/issue.md; names are checked before they become a repository.
  const bodies: Array<{ repo: string; body: string }> = [];
  const list = (p: string) => {
    try {
      return readdirSync(p).sort();
    } catch {
      return [];
    }
  };
  for (const owner of list(a.dir!).filter((o) => OWNER_RE.test(o))) {
    for (const repoName of list(join(a.dir!, owner)).filter((n) => NAME_RE.test(n) && !/^\.+$/.test(n))) {
      const file = join(a.dir!, owner, repoName, name, ISSUE_FILE);
      let st;
      try {
        st = statSync(file);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size > MAX_ISSUE_BODY * 4) {
        io.stderr(`learn publish: ${file} is not a report body\n`);
        return 1;
      }
      bodies.push({ repo: `${owner}/${repoName}`, body: readFileSync(file, "utf8") });
    }
  }
  if (bodies.length === 0) {
    io.stderr(`learn publish: no ${ISSUE_FILE} for ai-review/${name} under ${a.dir}\n`);
    return 1;
  }
  const results: Array<{ repo: string; action?: string; number?: number; error?: string }> = [];
  for (const { repo, body } of bodies) {
    try {
      if (body.length > 65_536) throw new Error("the body is longer than GitHub allows");
      const r = await upsertReportIssue(client, issueRepo!, repo, name, { title: learnIssueTitle(repo, name), body });
      io.stderr(`learn publish ${repo}: issue ${r.number} ${r.action}\n`);
      results.push({ repo, ...r });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      io.stderr(`learn publish ${repo}: failed: ${msg}\n`);
      results.push({ repo, error: msg });
    }
  }
  io.stdout(`${JSON.stringify({ issueRepo, results }, null, 2)}\n`);
  return results.every((r) => r.error === undefined) ? 0 : 1;
}

async function runLearnDraft(argv: string[], io: Io, deps: LearnDeps): Promise<number> {
  const env = deps.env ?? process.env;
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        store: { type: "string" },
        repo: { type: "string" },
        name: { type: "string" },
        since: { type: "string" },
        "min-prs": { type: "string" },
        "review-md": { type: "string" },
        "from-github": { type: "boolean" },
        model: { type: "string" },
        script: { type: "string" },
        "agent-dir": { type: "string" },
        "max-drafts": { type: "string" },
        "max-cost": { type: "string" },
        "rules-repo": { type: "string" },
        target: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`learn draft: ${(e as Error).message}\n\n${LEARN_USAGE}`);
    return 2;
  }
  const name = a.name ?? "main";
  const problems: string[] = [];
  if (a.store === undefined || a.store === "") problems.push("--store is required");
  if (a.repo === undefined || !REPO_RE.test(a.repo)) problems.push("--repo owner/name is required");
  if (!BOT_NAME_RE.test(name) || /^\.+$/.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  if ((a["review-md"] === undefined) === (a["from-github"] !== true)) problems.push("give one of --review-md and --from-github");
  if ((a.model === undefined) === (a.script === undefined)) problems.push("give one of --model and --script (P-4: no default model)");
  if (a.target !== undefined && a.target !== "org" && a.target !== "repo") problems.push("--target must be org or repo");
  if (a.target !== undefined && a["rules-repo"] === undefined) problems.push("--target needs --rules-repo (R-9)");
  if (a["rules-repo"] !== undefined && !REPO_RE.test(a["rules-repo"])) problems.push("--rules-repo must be owner/name");
  if (a.since !== undefined && (!SINCE_RE.test(a.since) || Number.isNaN(Date.parse(a.since)))) problems.push("--since must be a date, e.g. 2026-11-02, or an ISO time in UTC");
  const minPrs = a["min-prs"] === undefined ? LEARN_MIN_PRS : /^[1-9][0-9]{0,3}$/.test(a["min-prs"]) ? Number(a["min-prs"]) : NaN;
  if (Number.isNaN(minPrs)) problems.push("--min-prs must be a whole number from 1");
  const maxDrafts = a["max-drafts"] === undefined ? DEFAULT_MAX_DRAFTS : /^[0-9]{1,3}$/.test(a["max-drafts"]) ? Number(a["max-drafts"]) : NaN;
  if (Number.isNaN(maxDrafts)) problems.push("--max-drafts must be a whole number");
  const maxCost = a["max-cost"] === undefined ? DEFAULT_LEARNER_LIMITS.maxCostUsd : /^[0-9]+(\.[0-9]+)?$/.test(a["max-cost"]) && Number(a["max-cost"]) > 0 ? Number(a["max-cost"]) : NaN;
  if (maxCost !== undefined && Number.isNaN(maxCost)) problems.push("--max-cost must be a positive number of USD");
  let model: ModelRef | undefined;
  if (a.model !== undefined) {
    try {
      model = parseModelSpec(a.model);
    } catch (e) {
      problems.push(`--model: ${(e as Error).message}`);
    }
  }
  if (problems.length > 0) {
    io.stderr(`learn draft: ${problems.join("; ")}\n\n${LEARN_USAGE}`);
    return 2;
  }
  const repo = a.repo!;
  const store = new DirectoryStore(a.store!, name);
  let target = a.target === undefined ? undefined : rulesProposalTarget(a["rules-repo"]!, a.target as RulesLevel, repo);

  // REVIEW.md (or the target in the rules repository, R-9): a file, or the default branch's through a read-only client.
  let reviewMd: { text: string; commit?: string };
  try {
    if (a["review-md"] !== undefined) {
      reviewMd = { text: readFileSync(a["review-md"], "utf8") };
    } else {
      const client = gitHubClientFromEnv(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), log: (l) => io.stderr(`${l}\n`), readOnly: true });
      let at = await readReviewMd(client, target?.repo ?? repo, target?.path);
      if (at.text === undefined && target === undefined && a["rules-repo"] !== undefined) {
        // R-9: a repository whose REVIEW.md is kept centrally gets its proposals there.
        const central = rulesProposalTarget(a["rules-repo"], "repo", repo);
        const c = await readReviewMd(client, central.repo, central.path);
        if (c.text !== undefined) {
          io.stderr(`learn draft: ${repo} has no REVIEW.md of its own; drafting against ${central.repo}:${central.path}\n`);
          target = central;
          at = c;
        }
      }
      if (at.text === undefined) throw new Error(`${target?.repo ?? repo} has no ${target?.path ?? "REVIEW.md"} on ${at.branch}: nothing to edit`);
      reviewMd = { text: at.text, commit: at.commit };
    }
  } catch (e) {
    io.stderr(`learn draft: ${(e as Error).message}\n`);
    return 1;
  }

  // The learner's model step (P-4: only what the flags say).
  const { createPiSdkAgentStep, createScriptedProvider } = await import("../agent/index.ts");
  let agentStep: AgentStep;
  let withAgentDir = {};
  if (a["agent-dir"] !== undefined) {
    try {
      const dir = resolve(a["agent-dir"]);
      withAgentDir = agentDirStepOptions(dir, await loadAgentDir(dir, { explicit: true, forbiddenRoots: [resolve(a.store!)] }), true);
    } catch (e) {
      io.stderr(`learn draft: configuration error: ${(e as Error).message}\n`);
      return 1;
    }
  }
  if (a.script !== undefined) {
    const scripted = createScriptedProvider(JSON.parse(readFileSync(resolve(a.script), "utf8")) as Script);
    model = scripted.model("learner");
    agentStep = createPiSdkAgentStep({ providers: [scripted.provider], ...withAgentDir, retry: { enabled: false } });
  } else {
    agentStep = createPiSdkAgentStep(withAgentDir);
  }

  let report;
  let existing: Set<string>;
  try {
    report = buildLearnReport({ name, toolVersion: BOT_VERSION, minPrs, ...(a.since !== undefined ? { since: a.since } : {}), repos: [await readRepo(store, repo)] });
    // A refused draft (no valid edit: a timeout, a model that did not submit) is tried again.
    existing = new Set((await store.listProposals(repo)).filter((p) => p.status !== "refused").map((p) => p.id));
  } catch (e) {
    io.stderr(`learn draft: ${(e as Error).message}\n`);
    return 1;
  }
  const result = await draftProposals({
    report,
    repo,
    reviewMd,
    ...(target === undefined ? {} : { target }),
    agentStep,
    model: model!,
    modelSpec: a.model ?? "scripted/learner",
    existing,
    maxDrafts,
    limits: { ...DEFAULT_LEARNER_LIMITS, ...(maxCost === undefined ? {} : { maxCostUsd: maxCost }) },
    log: (l) => io.stderr(`${l}\n`),
  });
  const stored: Array<{ id: string; status: string; path: string }> = [];
  for (const p of result.proposals) {
    const r = await store.putProposal(p);
    stored.push({ id: p.id, status: p.status, path: r.path });
  }
  io.stdout(`${JSON.stringify({ repo, stored, skipped: result.skipped }, null, 2)}\n`);
  return 0;
}

async function runLearnValidate(argv: string[], io: Io, deps: LearnDeps): Promise<number> {
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        store: { type: "string" },
        repo: { type: "string" },
        name: { type: "string" },
        proposal: { type: "string" },
        "knowledge-dir": { type: "string" },
        "rules-dir": { type: "string" },
        "rules-ref": { type: "string" },
        variants: { type: "string" },
        out: { type: "string" },
        runs: { type: "string" },
        "runs-dir": { type: "string" },
        modcache: { type: "string" },
        "repo-dir": { type: "string", multiple: true },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`learn validate: ${(e as Error).message}\n\n${LEARN_USAGE}`);
    return 2;
  }
  const name = a.name ?? "main";
  const problems: string[] = [];
  for (const k of ["store", "variants", "out"] as const) if (a[k] === undefined || a[k] === "") problems.push(`--${k} is required`);
  if ((a["knowledge-dir"] ?? "") === "" && (a["rules-dir"] ?? "") === "") problems.push("--knowledge-dir is required (--rules-dir for a proposal to the rules repository)");
  if (a.repo === undefined || !REPO_RE.test(a.repo)) problems.push("--repo owner/name is required");
  if (a.proposal === undefined || !/^[0-9a-f]{12}$/.test(a.proposal)) problems.push("--proposal must be a proposal id (12 hex digits)");
  if (!BOT_NAME_RE.test(name) || /^\.+$/.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  const runs = a.runs === undefined ? 3 : /^[1-9][0-9]?$/.test(a.runs) ? Number(a.runs) : NaN;
  if (Number.isNaN(runs)) problems.push("--runs must be 1 to 99");
  const repoDirs: Record<string, string> = {};
  for (const v of a["repo-dir"] ?? []) {
    const eq = v.indexOf("=");
    const r = v.slice(0, eq);
    if (eq <= 0 || !REPO_RE.test(r) || v.slice(eq + 1) === "") problems.push(`--repo-dir must be <owner/name>=<dir>: ${JSON.stringify(v)}`);
    else repoDirs[r] = resolve(v.slice(eq + 1));
  }
  if (problems.length > 0) {
    io.stderr(`learn validate: ${problems.join("; ")}\n\n${LEARN_USAGE}`);
    return 2;
  }
  const store = new DirectoryStore(a.store!, name);
  const { ValidateError, validateProposal } = await import("../learn/validate.ts");
  try {
    const proposal = await store.getProposal(a.repo!, a.proposal!);
    if (proposal === undefined) throw new ValidateError(`no proposal ${a.proposal} for ${a.repo} in the store`);
    const variants = readVariants(resolve(a.variants!));
    const r = await validateProposal({
      store,
      proposal,
      ...(a["knowledge-dir"] === undefined ? {} : { knowledgeDir: resolve(a["knowledge-dir"]) }),
      ...(a["rules-dir"] === undefined ? {} : { rulesDir: resolve(a["rules-dir"]) }),
      ...(a["rules-ref"] === undefined ? {} : { rulesRef: a["rules-ref"] }),
      variants,
      runsPerCase: runs,
      outDir: resolve(a.out!),
      runsDir: resolve(a["runs-dir"] ?? join(tmpdir(), "review-bot-runs")),
      name,
      ...(a.modcache === undefined ? {} : { modcache: resolve(a.modcache) }),
      ...(Object.keys(repoDirs).length === 0 ? {} : { repoDirs }),
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
      ...(deps.validate ?? {}),
      log: (l) => io.stderr(`${l}\n`),
    });
    io.stdout(`${JSON.stringify({ repo: a.repo, proposal: a.proposal, verdict: r.validation.verdict, reasons: r.validation.reasons, out: resolve(a.out!) }, null, 2)}\n`);
    return 0;
  } catch (e) {
    if (e instanceof ValidateError || e instanceof VariantsError) {
      io.stderr(`learn validate: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
}

async function runLearnPropose(argv: string[], io: Io, deps: LearnDeps): Promise<number> {
  const env = deps.env ?? process.env;
  let a;
  try {
    a = parseArgs({
      args: argv,
      options: {
        store: { type: "string" },
        repo: { type: "string", multiple: true },
        name: { type: "string" },
        "max-open": { type: "string" },
        "server-url": { type: "string" },
        "rules-repo": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }).values;
  } catch (e) {
    io.stderr(`learn propose: ${(e as Error).message}\n\n${LEARN_USAGE}`);
    return 2;
  }
  const name = a.name ?? "main";
  const problems: string[] = [];
  if (a.store === undefined || a.store === "") problems.push("--store is required");
  for (const repo of a.repo ?? []) if (!REPO_RE.test(repo)) problems.push(`--repo must be owner/name: ${JSON.stringify(repo)}`);
  if (!BOT_NAME_RE.test(name) || /^\.+$/.test(name)) problems.push(`invalid --name: ${JSON.stringify(name)}`);
  const maxOpen = a["max-open"] === undefined ? DEFAULT_MAX_OPEN : /^[0-9]{1,2}$/.test(a["max-open"]) ? Number(a["max-open"]) : NaN;
  if (Number.isNaN(maxOpen)) problems.push("--max-open must be a whole number (L-8: 1 or 2)");
  if (a["rules-repo"] !== undefined && !REPO_RE.test(a["rules-repo"])) problems.push("--rules-repo must be owner/name");
  let serverUrl = "https://github.com";
  try {
    serverUrl = checkServerUrl(a["server-url"] ?? env.GITHUB_SERVER_URL ?? serverUrl);
  } catch (e) {
    problems.push(`--server-url: ${(e as Error).message}`);
  }
  if (problems.length > 0) {
    io.stderr(`learn propose: ${problems.join("; ")}\n\n${LEARN_USAGE}`);
    return 2;
  }
  let client: GitHubClient;
  try {
    // Writes: an installation token only (C-5).
    client = gitHubClientFromEnv(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), log: (l) => io.stderr(`${l}\n`) });
  } catch (e) {
    io.stderr(`learn propose: ${(e as Error).message}\n`);
    return 2;
  }
  const store = new DirectoryStore(a.store!, name);
  const results: Array<ProposeResult | { repo: string; error: string }> = [];
  let failed = false;
  for (const repo of a.repo !== undefined ? [...new Set(a.repo)] : await store.listRepos()) {
    try {
      const r = await proposeForRepo({
        client,
        store,
        repo,
        name,
        maxOpen,
        serverUrl,
        ...(a["rules-repo"] === undefined ? {} : { rulesRepo: a["rules-repo"] }),
        log: (l) => io.stderr(`${l}\n`),
      });
      if (r.errors.length > 0) failed = true;
      io.stderr(`learn propose ${repo}: ${r.opened.length} opened, ${r.waiting.length} waiting for the review budget, ${r.skipped.length} skipped\n`);
      results.push(r);
    } catch (e) {
      // One repository that fails does not stop the others.
      const msg = e instanceof Error ? e.message : String(e);
      io.stderr(`learn propose ${repo}: failed: ${msg}\n`);
      results.push({ repo, error: msg });
      failed = true;
    }
  }
  io.stdout(`${JSON.stringify({ results }, null, 2)}\n`);
  return failed ? 1 : 0;
}
