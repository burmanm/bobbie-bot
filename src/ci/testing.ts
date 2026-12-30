/** A scripted GitHub REST API for the CI tests. No network. */
import type { Fetch } from "./github.ts";

export interface FakeRepo {
  pulls: Record<number, {
    number: number;
    state?: string;
    draft?: boolean;
    user: { login: string; type?: string };
    labels: string[];
    head: string;
    base: string;
    baseRef?: string;
    title?: string;
    association?: string;
    /** GitHub's mergeable and mergeStateStatus; MERGEABLE and CLEAN unless set. */
    mergeable?: string;
    mergeState?: string;
    reviewDecision?: string;
    reviews?: Array<{ state: string; login: string; bot?: boolean; body?: string; head?: string }>;
    threads?: Array<{ resolved?: boolean; author: string; bot?: boolean; body: string }>;
    autoMerge?: { by: string; bot?: boolean; body?: string; method?: string };
  }>;
  /** Head SHA → what `compare/{base}...{head}` answers; `mergeBase` defaults to the base asked for. */
  comparisons?: Record<string, {
    mergeBase?: string;
    total?: number;
    commits: Array<{ sha: string; author?: string; committer?: string; verified?: boolean }>;
    files: Array<{ filename: string; status: string; previous_filename?: string; additions?: number; deletions?: number }>;
  }>;
  /** Repository settings; all on unless set. */
  settings?: { autoMerge?: boolean; squash?: boolean; merge?: boolean; approve?: boolean };
  /** Approving reviews the branches need, and whether a code owner's must be among them (a bot is none). */
  approvals?: { count: number; codeOwner?: boolean };
  /** Dismissing a review is refused. */
  noDismissals?: boolean;
  /** Called after the job approved, before the answer is read. */
  onApproved?: (pr: number) => void;
  /** The identity GraphQL mutations act as; a bot (GITHUB_TOKEN) unless set. */
  actor?: { login: string; bot: boolean };
  /** Answers the next merge calls with this status and message, once each. */
  mergeErrors?: Array<{ status: number; message: string }>;
  /** Called after a label is added, before anything else is read: a push in the meantime, say. */
  onLabelAdded?: (pr: number) => void;
  /** login → role_name; anything missing is a 404. */
  roles: Record<string, string>;
  /** PR number → label events, oldest first. */
  events?: Record<number, Array<{ event: string; label: string; actor: string }>>;
  /** "path@ref" → text */
  files?: Record<string, string>;
  checks?: Array<{
    id: number;
    name: string;
    head_sha: string;
    status: string;
    conclusion: string | null;
    suite?: number;
    app?: string;
    started_at?: string;
    completed_at?: string;
    output?: { title: string; summary: string };
  }>;
  /** Branch → required contexts of classic branch protection. */
  protection?: Record<string, string[]>;
  /** Branch → required contexts from rulesets. */
  rulesets?: Record<string, string[]>;
  statuses?: Array<{ sha: string; context: string; state: string; updated_at?: string }>;
  workflowRuns?: Array<{ id: number; head_sha: string; name: string; status: string; conclusion: string | null; updated_at?: string; event?: string; path?: string; check_suite_id?: number }>;
  /** Endpoints (path prefixes) that answer 403, e.g. "/actions/runs". */
  forbidden?: string[];
  /** Check run ids whose update is refused (created by another identity). */
  foreignChecks?: number[];
  /** The default branch and its head commit. */
  defaultBranch?: { name: string; sha: string };
  /** Commit SHA → recursive tree listing. */
  trees?: Record<string, Array<{ path: string; mode: string; type: string; sha: string; size?: number }>>;
  /** Blob SHA → content. */
  blobs?: Record<string, string>;
}

export interface Call {
  method: string;
  path: string;
  body?: unknown;
  auth?: string;
}

export function fakeGithub(repo: FakeRepo, eventsPerPage = 100): { fetch: Fetch; calls: Call[] } {
  const calls: Call[] = [];
  let nextCheck = 1000;
  const fetch: Fetch = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    const body = init.body === undefined ? undefined : (JSON.parse(init.body) as unknown);
    calls.push({ method: init.method, path: `${path}${u.search}`, ...(body === undefined ? {} : { body }), ...(init.headers.Authorization ? { auth: init.headers.Authorization } : {}) });
    const reply = (status: number, data?: unknown, headers: Record<string, string> = {}) => ({
      status,
      headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      text: async () => (data === undefined ? "" : typeof data === "string" ? data : JSON.stringify(data)),
    });
    let m: RegExpExecArray | null;
    if (repo.forbidden?.some((f) => path.startsWith(f))) return reply(403, { message: "Resource not accessible by integration" });
    if (init.method === "POST" && u.pathname === "/graphql") return reply(200, graphql(repo, body as { query: string; variables: Record<string, unknown> }));
    const pullJson = (p: FakeRepo["pulls"][number]) => ({
      number: p.number,
      state: p.state ?? "open",
      draft: p.draft ?? false,
      user: { login: p.user.login, type: p.user.type ?? "User" },
      labels: p.labels.map((name) => ({ name })),
      head: { sha: p.head },
      base: { sha: p.base, ref: p.baseRef ?? "main" },
    });
    if (init.method === "GET" && path === "/pulls") {
      return reply(200, Object.values(repo.pulls).filter((p) => (p.state ?? "open") === "open").map(pullJson));
    }
    if (init.method === "GET" && (m = /^\/pulls\/(\d+)$/.exec(path))) {
      const p = repo.pulls[Number(m[1])];
      if (!p) return reply(404, { message: "Not Found" });
      return reply(200, pullJson(p));
    }
    if (init.method === "GET" && (m = /^\/branches\/(.+)$/.exec(path))) {
      const contexts = repo.protection?.[decodeURIComponent(m[1]!)];
      return reply(200, { name: m[1], protection: contexts ? { enabled: true, required_status_checks: { contexts, checks: [] } } : { enabled: false } });
    }
    if (init.method === "GET" && (m = /^\/rules\/branches\/(.+)$/.exec(path))) {
      const contexts = repo.rulesets?.[decodeURIComponent(m[1]!)];
      return reply(200, contexts ? [{ type: "required_status_checks", parameters: { required_status_checks: contexts.map((context) => ({ context })) } }] : []);
    }
    if (init.method === "GET" && (m = /^\/commits\/([^/]+)\/status$/.exec(path))) {
      return reply(200, { state: "x", statuses: (repo.statuses ?? []).filter((s) => s.sha === m![1]) });
    }
    if (init.method === "GET" && path === "/actions/runs") {
      return reply(200, { workflow_runs: (repo.workflowRuns ?? []).filter((w) => w.head_sha === u.searchParams.get("head_sha")) });
    }
    if (init.method === "GET" && (m = /^\/collaborators\/([^/]+)\/permission$/.exec(path))) {
      const role = repo.roles[decodeURIComponent(m[1]!)];
      if (role === undefined) return reply(404, { message: "Not Found" });
      const permission = role === "maintain" ? "write" : role === "triage" ? "read" : role;
      return reply(200, { permission, role_name: role });
    }
    if (init.method === "GET" && (m = /^\/issues\/(\d+)\/events$/.exec(path))) {
      const all = (repo.events?.[Number(m[1])] ?? []).map((e) => ({ event: e.event, label: { name: e.label }, actor: { login: e.actor }, created_at: "2026-11-20T00:00:00Z" }));
      const page = Number(u.searchParams.get("page") ?? "1");
      const slice = all.slice((page - 1) * eventsPerPage, page * eventsPerPage);
      const headers: Record<string, string> = {};
      if (page * eventsPerPage < all.length) headers.link = `<${u.origin}/repos/o/r/issues/${m[1]}/events?per_page=100&page=${page + 1}>; rel="next"`;
      return reply(200, slice, headers);
    }
    if (init.method === "GET" && path === "" && repo.defaultBranch !== undefined) return reply(200, { default_branch: repo.defaultBranch.name });
    if (init.method === "GET" && (m = /^\/commits\/([^/]+)$/.exec(path)) && decodeURIComponent(m[1]!) === repo.defaultBranch?.name) {
      return reply(200, { sha: repo.defaultBranch.sha });
    }
    if (init.method === "GET" && (m = /^\/git\/trees\/([0-9a-f]+)$/.exec(path))) {
      const tree = repo.trees?.[m[1]!];
      return tree === undefined ? reply(404, { message: "Not Found" }) : reply(200, { sha: m[1], tree, truncated: false });
    }
    if (init.method === "GET" && (m = /^\/git\/blobs\/([0-9a-z]+)$/.exec(path))) {
      const text = repo.blobs?.[m[1]!];
      return text === undefined ? reply(404, { message: "Not Found" }) : reply(200, { encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    if (init.method === "GET" && (m = /^\/contents\/(.+)$/.exec(path))) {
      const text = repo.files?.[`${decodeURIComponent(m[1]!)}@${u.searchParams.get("ref")}`];
      return text === undefined ? reply(404, { message: "Not Found" }) : reply(200, text);
    }
    if (init.method === "POST" && path === "/check-runs") {
      const b = body as { name: string; head_sha: string; status: string; conclusion?: string; started_at?: string; output?: { title: string; summary: string } };
      const id = nextCheck++;
      (repo.checks ??= []).unshift({
        id,
        name: b.name,
        head_sha: b.head_sha,
        status: b.status,
        conclusion: b.conclusion ?? null,
        ...(b.started_at ? { started_at: b.started_at } : {}),
        ...(b.output ? { output: b.output } : {}),
      });
      return reply(201, { id });
    }
    if (init.method === "GET" && (m = /^\/commits\/([^/]+)\/check-runs$/.exec(path))) {
      const name = u.searchParams.get("check_name");
      const runs = (repo.checks ?? []).filter((c) => c.head_sha === m![1] && (name === null || c.name === name));
      return reply(200, {
        total_count: runs.length,
        check_runs: runs.map((c) => ({
          id: c.id,
          name: c.name,
          status: c.status,
          conclusion: c.conclusion,
          started_at: c.started_at ?? null,
          completed_at: c.completed_at ?? null,
          app: { slug: c.app ?? "github-actions" },
          check_suite: c.suite === undefined ? null : { id: c.suite },
          output: c.output ?? { title: null, summary: null },
        })),
      });
    }
    if (init.method === "PATCH" && (m = /^\/check-runs\/(\d+)$/.exec(path))) {
      const id = Number(m[1]);
      if (repo.foreignChecks?.includes(id)) return reply(403, { message: "Invalid app_id" });
      const c = repo.checks?.find((x) => x.id === id);
      if (!c) return reply(404, { message: "Not Found" });
      const b = body as { status: string; conclusion?: string; output?: { title: string; summary: string } };
      c.status = b.status;
      c.conclusion = b.conclusion ?? null;
      if (b.output) c.output = b.output;
      return reply(200, { id });
    }
    if (init.method === "GET" && (m = /^\/compare\/([^/]+)\.\.\.([^/]+)$/.exec(path))) {
      const c = repo.comparisons?.[m[2]!];
      if (c === undefined) return reply(404, { message: "Not Found" });
      const person = (login: string | undefined) => (login === undefined ? null : { login });
      return reply(200, {
        merge_base_commit: { sha: c.mergeBase ?? m[1] },
        total_commits: c.total ?? c.commits.length,
        commits: c.commits.map((x) => ({ sha: x.sha, author: person(x.author), committer: person(x.committer), commit: { verification: { verified: x.verified ?? false } } })),
        files: c.files,
      });
    }
    if (init.method === "POST" && (m = /^\/issues\/(\d+)\/labels$/.exec(path))) {
      const p = repo.pulls[Number(m[1])]!;
      for (const l of (body as { labels: string[] }).labels) if (!p.labels.includes(l)) p.labels.push(l);
      repo.onLabelAdded?.(p.number);
      return reply(200, []);
    }
    if (init.method === "PUT" && (m = /^\/pulls\/(\d+)\/merge$/.exec(path))) {
      const p = repo.pulls[Number(m[1])]!;
      const b = body as { sha?: string };
      const error = repo.mergeErrors?.shift();
      if (error !== undefined) return reply(error.status, { message: error.message });
      if (b.sha !== p.head) return reply(409, { message: "Head branch was modified. Review and try the merge again." });
      if ((p.state ?? "open") !== "open" || waiting(repo, p) || decision(repo, p) === "REVIEW_REQUIRED") return reply(405, { message: "Pull Request is not mergeable" });
      p.state = "merged";
      return reply(200, { merged: true });
    }
    if (init.method === "DELETE" && (m = /^\/issues\/(\d+)\/labels\/(.+)$/.exec(path))) {
      const p = repo.pulls[Number(m[1])];
      const label = decodeURIComponent(m[2]!);
      if (!p || !p.labels.includes(label)) return reply(404, { message: "Label does not exist" });
      p.labels = p.labels.filter((l) => l !== label);
      return reply(200, []);
    }
    return reply(500, { message: `fake GitHub has no route for ${init.method} ${path}` });
  };
  return { fetch, calls };
}

type FakePull = FakeRepo["pulls"][number];

/** Whether GitHub would not merge the PR now: a check the branch requires has not succeeded, or `mergeState` says so. */
function waiting(repo: FakeRepo, p: FakePull): boolean {
  if (p.mergeState !== undefined) return !["CLEAN", "UNSTABLE", "HAS_HOOKS"].includes(p.mergeState);
  const branch = p.baseRef ?? "main";
  const required = [...(repo.protection?.[branch] ?? []), ...(repo.rulesets?.[branch] ?? [])];
  const passed = (n: string) =>
    (repo.checks ?? []).some((c) => c.head_sha === p.head && c.name === n && ["success", "skipped", "neutral"].includes(c.conclusion ?? "")) ||
    (repo.statuses ?? []).some((s) => s.sha === p.head && s.context === n && s.state === "success");
  return !required.every(passed);
}

/** GitHub's reviewDecision: null where the branch needs no review. An approval counts whatever head it was given for, as GitHub's does unless stale ones are dismissed. */
function decision(repo: FakeRepo, p: FakePull): string | null {
  if (p.reviewDecision !== undefined) return p.reviewDecision;
  if (repo.approvals === undefined) return null;
  const by = new Map((p.reviews ?? []).filter((r) => r.state !== "DISMISSED").map((r) => [r.login, r]));
  const approved = [...by.values()].filter((r) => r.state === "APPROVED");
  return approved.length >= repo.approvals.count && (repo.approvals.codeOwner !== true || approved.some((r) => r.bot !== true)) ? "APPROVED" : "REVIEW_REQUIRED";
}

/** The PR state job's GraphQL requests, told apart by their name; GitHub's own rules on when auto-merge can be turned on. */
function graphql(repo: FakeRepo, q: { query: string; variables: Record<string, unknown> }): unknown {
  const actor = (login: string, bot: boolean) => ({ __typename: bot ? "Bot" : "User", login });
  const request = (p: FakePull) => (p.autoMerge === undefined ? null : { enabledBy: actor(p.autoMerge.by, p.autoMerge.bot === true), commitBody: p.autoMerge.body ?? null });
  const byId = Object.values(repo.pulls).find((p) => `PR_${p.number}` === q.variables.id);
  const error = (message: string) => ({ data: null, errors: [{ message }] });
  if (q.query.includes("enablePullRequestAutoMerge")) {
    const p = byId!;
    if (repo.settings?.autoMerge === false) return error("Pull request Auto merge is not allowed for this repository");
    if (q.variables.head !== p.head) return error("Head sha didn't match expected");
    if (!waiting(repo, p)) return error("Pull request Pull request is in clean status");
    const who = repo.actor ?? { login: "github-actions", bot: true };
    p.autoMerge = { by: who.login, bot: who.bot, body: String(q.variables.body), method: String(q.variables.method) };
    return { data: { enablePullRequestAutoMerge: { pullRequest: { state: "OPEN", headRefOid: p.head, autoMergeRequest: request(p) } } } };
  }
  if (q.query.includes("disablePullRequestAutoMerge")) {
    delete byId!.autoMerge;
    return { data: { disablePullRequestAutoMerge: { pullRequest: { id: q.variables.id } } } };
  }
  if (q.query.includes("addPullRequestReview")) {
    const p = byId!;
    const who = repo.actor ?? { login: "github-actions", bot: true };
    if (repo.settings?.approve === false) return error("GitHub Actions is not permitted to approve pull requests.");
    if (p.user.login.replace(/\[bot\]$/, "") === who.login) return error("Can not approve your own pull request");
    (p.reviews ??= []).push({ state: "APPROVED", login: who.login, bot: who.bot, body: String(q.variables.body), head: String(q.variables.head) });
    repo.onApproved?.(p.number);
    return { data: { addPullRequestReview: { pullRequestReview: { id: `R_${p.number}_${p.reviews.length - 1}`, state: "APPROVED", pullRequest: { state: (p.state ?? "open").toUpperCase(), headRefOid: p.head, reviewDecision: decision(repo, p) } } } } };
  }
  if (q.query.includes("dismissPullRequestReview")) {
    if (repo.noDismissals === true) return error("Could not dismiss the review");
    const [, pr, n] = String(q.variables.id).split("_");
    repo.pulls[Number(pr)]!.reviews![Number(n)]!.state = "DISMISSED";
    return { data: { dismissPullRequestReview: { pullRequestReview: { id: q.variables.id } } } };
  }
  if (q.query.includes("node(id: $id)")) return { data: { node: { state: (byId!.state ?? "open").toUpperCase(), headRefOid: byId!.head, reviewDecision: decision(repo, byId!) } } };
  const p = repo.pulls[Number(q.variables.number)];
  if (p === undefined) return error("Could not resolve to a PullRequest");
  const from = Number(q.variables.cursor ?? 0);
  const threads = p.threads ?? [];
  return {
    data: {
      repository: {
        autoMergeAllowed: repo.settings?.autoMerge ?? true,
        squashMergeAllowed: repo.settings?.squash ?? true,
        mergeCommitAllowed: repo.settings?.merge ?? true,
        pullRequest: {
          id: `PR_${p.number}`,
          state: (p.state ?? "open").toUpperCase(),
          isDraft: p.draft ?? false,
          title: p.title ?? `PR ${p.number}`,
          headRefOid: p.head,
          baseRefName: p.baseRef ?? "main",
          baseRef: { target: { oid: p.base } },
          mergeable: p.mergeable ?? "MERGEABLE",
          mergeStateStatus: p.mergeState ?? (waiting(repo, p) ? "BLOCKED" : "CLEAN"),
          reviewDecision: decision(repo, p),
          authorAssociation: p.association ?? "MEMBER",
          // GraphQL gives a bot's login without the [bot] REST adds.
          author: actor(p.user.login.replace(/\[bot\]$/, ""), p.user.type === "Bot"),
          labels: { nodes: p.labels.map((name) => ({ name })) },
          autoMergeRequest: request(p),
          latestOpinionatedReviews: { nodes: (p.reviews ?? []).map((r) => ({ state: r.state, author: { login: r.login } })) },
          reviews: {
            nodes: (p.reviews ?? []).flatMap((r, n) => (["APPROVED", "DISMISSED"].includes(r.state) ? [{ id: `R_${p.number}_${n}`, state: r.state, body: r.body ?? "", author: actor(r.login, r.bot === true) }] : [])),
          },
          reviewThreads: {
            pageInfo: { hasNextPage: from + 100 < threads.length, endCursor: String(from + 100) },
            nodes: threads.slice(from, from + 100).map((t) => ({ isResolved: t.resolved ?? false, comments: { nodes: [{ body: t.body, author: actor(t.author, t.bot === true) }] } })),
          },
        },
      },
    },
  };
}

export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
export const SHA_C = "c".repeat(40);
