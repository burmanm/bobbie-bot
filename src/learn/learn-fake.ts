/**
 * A fake GitHub for the learn job's tests (R-5): repositories with a default
 * branch and files, issues and PRs with labels, and the git-data calls a
 * learn PR needs. Records every request. Not imported by production code.
 */
import { createHash } from "node:crypto";
import { applyReviewMdEdit, type CheckProposal, type LearnProposal, PROPOSAL_SCHEMA_VERSION, type ProposalValidation } from "../core/index.ts";
import type { FetchLike } from "../platform/github-client.ts";

export interface FakeLearnUser {
  login: string;
  type: "Bot" | "User";
}

export const LEARN_BOT: FakeLearnUser = { login: "review-bot-learn[bot]", type: "Bot" };
export const PERSON: FakeLearnUser = { login: "owner", type: "User" };

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  user: FakeLearnUser;
  pr?: { head: string; base: string; merged: boolean };
}

export interface FakeRepo {
  defaultBranch: string;
  /** Branch → head commit. */
  branches: Map<string, string>;
  /** Commit → path → text. */
  trees: Map<string, Map<string, string>>;
  issues: FakeIssue[];
}

export interface FakeRequest {
  method: string;
  path: string;
  query: string;
  body: unknown;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function blobSha(text: string): string {
  // Not git's hash; stable and distinct per content, which is all the tests need.
  let h = 0n;
  for (const c of Buffer.from(text)) h = (h * 131n + BigInt(c)) % (1n << 160n);
  return h.toString(16).padStart(40, "0");
}

export class FakeLearnGitHub {
  readonly repos = new Map<string, FakeRepo>();
  readonly requests: FakeRequest[] = [];
  /** The identity writes are made as. */
  as: FakeLearnUser = LEARN_BOT;
  private nextNumber = 1;
  private nextCommit = 1;
  /** Fail the next matching request with this status. */
  faults: Array<{ method: string; path: RegExp; status: number }> = [];

  addRepo(repo: string, files: Record<string, string> = {}, defaultBranch = "main"): FakeRepo {
    const commit = this.commit();
    const r: FakeRepo = { defaultBranch, branches: new Map([[defaultBranch, commit]]), trees: new Map([[commit, new Map(Object.entries(files))]]), issues: [] };
    this.repos.set(repo, r);
    return r;
  }

  /** A new commit on the default branch with `files` changed. */
  commitFiles(repo: string, files: Record<string, string>): string {
    const r = this.repos.get(repo)!;
    const parent = r.branches.get(r.defaultBranch)!;
    const commit = this.commit();
    r.trees.set(commit, new Map([...r.trees.get(parent)!, ...Object.entries(files)]));
    r.branches.set(r.defaultBranch, commit);
    return commit;
  }

  addIssue(repo: string, o: Partial<FakeIssue> & { title: string }): FakeIssue {
    const issue: FakeIssue = { number: this.nextNumber++, body: "", state: "open", labels: [], user: this.as, ...o };
    this.repos.get(repo)!.issues.push(issue);
    return issue;
  }

  writes(): FakeRequest[] {
    return this.requests.filter((r) => r.method !== "GET");
  }

  private commit(): string {
    return (this.nextCommit++).toString(16).padStart(40, "c");
  }

  readonly fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const rec: FakeRequest = { method: init.method ?? "GET", path: decodeURIComponent(u.pathname), query: u.search, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined };
    this.requests.push(rec);
    const fault = this.faults.findIndex((f) => f.method === rec.method && f.path.test(rec.path));
    if (fault >= 0) {
      const [f] = this.faults.splice(fault, 1);
      return json(f!.status, { message: `injected ${f!.status}` });
    }
    return this.handle(rec, u);
  };

  private handle(r: FakeRequest, u: URL): Response {
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(r.path);
    if (m === null) return json(404, { message: "Not Found" });
    const repo = this.repos.get(m[1]!);
    if (repo === undefined) return json(404, { message: "Not Found" });
    const rest = m[2] ?? "";
    const body = (r.body ?? {}) as Record<string, unknown>;
    let x: RegExpExecArray | null;

    if (r.method === "GET" && rest === "") return json(200, { default_branch: repo.defaultBranch });
    if (r.method === "GET" && (x = /^\/branches\/(.+)$/.exec(rest))) {
      const sha = repo.branches.get(x[1]!);
      return sha === undefined ? json(404, { message: "Branch not found" }) : json(200, { name: x[1], commit: { sha } });
    }
    if (r.method === "GET" && (x = /^\/contents\/(.+)$/.exec(rest))) {
      const ref = u.searchParams.get("ref") ?? repo.branches.get(repo.defaultBranch)!;
      const commit = repo.branches.get(ref) ?? ref;
      const text = repo.trees.get(commit)?.get(x[1]!);
      if (text === undefined) return json(404, { message: "Not Found" });
      return json(200, { type: "file", sha: blobSha(text), size: Buffer.byteLength(text), encoding: "base64", content: Buffer.from(text).toString("base64") });
    }
    if (r.method === "GET" && rest === "/issues") {
      const label = u.searchParams.get("labels");
      const items = repo.issues
        .filter((i) => label === null || i.labels.includes(label))
        .sort((a, b) => b.number - a.number)
        .map((i) => this.issueJson(i));
      const per = Number(u.searchParams.get("per_page") ?? 30);
      const page = Number(u.searchParams.get("page") ?? 1);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (page * per < items.length) {
        const next = new URL(u);
        next.searchParams.set("page", String(page + 1));
        headers.link = `<${next.toString()}>; rel="next"`;
      }
      return new Response(JSON.stringify(items.slice((page - 1) * per, page * per)), { status: 200, headers });
    }
    if (r.method === "POST" && rest === "/issues") {
      const issue = this.addIssue(m[1]!, { title: String(body.title), body: String(body.body ?? ""), labels: (body.labels as string[] | undefined) ?? [], user: this.as });
      return json(201, this.issueJson(issue));
    }
    if (r.method === "PATCH" && (x = /^\/issues\/(\d+)$/.exec(rest))) {
      const issue = repo.issues.find((i) => i.number === Number(x![1]));
      if (issue === undefined) return json(404, { message: "Not Found" });
      if (body.title !== undefined) issue.title = String(body.title);
      if (body.body !== undefined) issue.body = String(body.body);
      if (body.state !== undefined) issue.state = body.state === "closed" ? "closed" : "open";
      return json(200, this.issueJson(issue));
    }
    if (r.method === "POST" && (x = /^\/issues\/(\d+)\/labels$/.exec(rest))) {
      const issue = repo.issues.find((i) => i.number === Number(x![1]));
      if (issue === undefined) return json(404, { message: "Not Found" });
      for (const l of (body.labels as string[] | undefined) ?? []) if (!issue.labels.includes(l)) issue.labels.push(l);
      return json(200, issue.labels.map((name) => ({ name })));
    }
    // git data and pulls (L-4 step 7)
    if (r.method === "POST" && rest === "/git/refs") {
      const ref = String(body.ref);
      const name = ref.replace(/^refs\/heads\//, "");
      if (repo.branches.has(name)) return json(422, { message: "Reference already exists" });
      repo.branches.set(name, String(body.sha));
      return json(201, { ref, object: { sha: body.sha } });
    }
    if (r.method === "PUT" && (x = /^\/contents\/(.+)$/.exec(rest))) {
      const branch = String(body.branch);
      const head = repo.branches.get(branch);
      if (head === undefined) return json(404, { message: "Branch not found" });
      const path = x[1]!;
      const current = repo.trees.get(head)?.get(path);
      if (current !== undefined && body.sha !== blobSha(current)) return json(409, { message: `${path} does not match ${String(body.sha)}` });
      const commit = this.commit();
      repo.trees.set(commit, new Map([...repo.trees.get(head)!, [path, Buffer.from(String(body.content), "base64").toString("utf8")]]));
      repo.branches.set(branch, commit);
      return json(200, { commit: { sha: commit } });
    }
    if (r.method === "GET" && rest === "/pulls") {
      const head = u.searchParams.get("head")?.split(":")[1];
      return json(200, repo.issues.filter((i) => i.pr !== undefined && (head === undefined || i.pr.head === head)).map((i) => ({ number: i.number, state: i.state, head: { ref: i.pr!.head } })));
    }
    if (r.method === "POST" && rest === "/pulls") {
      if (!repo.branches.has(String(body.head))) return json(422, { message: "head does not exist" });
      const issue = this.addIssue(m[1]!, { title: String(body.title), body: String(body.body ?? ""), user: this.as, pr: { head: String(body.head), base: String(body.base), merged: false } });
      return json(201, { number: issue.number, html_url: `https://github.test/${m[1]}/pull/${issue.number}` });
    }
    return json(404, { message: `fake GitHub: no route for ${r.method} ${r.path}` });
  }

  private issueJson(i: FakeIssue) {
    return {
      number: i.number,
      title: i.title,
      body: i.body,
      state: i.state,
      labels: i.labels.map((name) => ({ name })),
      user: { login: i.user.login, type: i.user.type },
      ...(i.pr === undefined ? {} : { pull_request: { merged_at: i.pr.merged ? "2026-11-30T00:00:00Z" : null } }),
    };
  }
}

export { blobSha as fakeBlobSha };

export const REVIEW_MD = "## Focus on\n\n1. Nil maps.\n\n## Don't flag\n\n- Style.\n";
const sha = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

/** A drafted proposal for o/r whose replay with a real model passed. */
export function validatedProposal(id: string, over: Partial<LearnProposal> = {}, v: Partial<ProposalValidation> = {}, reviewMd = REVIEW_MD): LearnProposal {
  const edit = over.edit ?? { op: "add" as const, section: "Don't flag", text: `Per-request caches (${id}).` };
  const applied = applyReviewMdEdit(reviewMd, edit);
  if (!applied.ok) throw new Error(applied.reason);
  return {
    tool: "review-bot",
    toolVersion: "0.0.0",
    repo: "o/r",
    generatedAt: "2026-11-30T00:00:00.000Z",
    kind: "learn-proposal",
    schemaVersion: PROPOSAL_SCHEMA_VERSION as 1,
    name: "main",
    id,
    action: "dont-flag",
    cluster: {
      kind: "outcomes",
      outcome: "intentional",
      category: "correctness",
      pattern: "pkg/**/*.go",
      prs: [1, 2, 3],
      findings: [1, 2, 3].map((n) => ({ prNumber: n, commentId: String(100 + n), runId: `run-${n}`, fingerprint: "a".repeat(64), path: `pkg/c${n}.go`, startLine: 3, endLine: 4, tag: "important" as const, mechanizable: false, counted: true, reason: "per request on purpose", actorRole: "maintainer" as const })),
      missed: [],
    },
    reviewMd: { sha256: sha(reviewMd) },
    status: "drafted",
    edit,
    editedSha256: sha(applied.text),
    rationale: "Three maintainers said the cache is per request.",
    learner: { model: "openrouter/x", servedModels: ["x"], costUsd: 0.01, usageComplete: true, outcome: "ok" },
    validation: {
      verdict: "pass",
      reasons: [],
      at: "2026-12-01T00:00:00.000Z",
      runsPerCase: 3,
      editedSha256: sha(applied.text),
      servedModels: ["vendor/model-1"],
      scripted: false,
      costUsd: 1.25,
      cases: [{ id: "pr-1", prNumber: 1, runId: "run-1", headSha: "2".repeat(40), runs: { baseline: 3, candidate: 3 }, unwanted: [{ path: "pkg/c1.go", startLine: 3, endLine: 4, baseline: 3, candidate: 0 }], keep: [], missed: [] }],
      skipped: [],
      ...v,
    },
    ...over,
  };
}


/** A ready check proposal for o/r that deletes "Focus on 1" of REVIEW_MD (R-6 step 5 tests). */
export function readyCheck(id: string, over: Partial<CheckProposal> = {}): CheckProposal {
  const del = { op: "delete" as const, section: "focus on", line: "Nil maps." };
  const edited = applyReviewMdEdit(REVIEW_MD, del);
  if (!edited.ok) throw new Error(edited.reason);
  return {
    tool: "review-bot",
    toolVersion: "0.0.0",
    repo: "o/r",
    generatedAt: "2026-11-30T00:00:00.000Z",
    kind: "learn-check",
    schemaVersion: 1,
    name: "main",
    id,
    clusterId: "c".repeat(12),
    category: "correctness",
    rule: "REVIEW.md: focus on 1",
    pattern: "pkg/**/*.go",
    prs: [1, 2, 3],
    scripts: [{ runId: "run-1", scriptId: "script-1" }],
    spec: { pattern: "\\.items\\[[a-z]+\\] =", dir: "pkg", name: "*.go", ignoreCase: false },
    files: [
      { path: `.review/checks/${id}/check.sh`, text: "#!/bin/sh\n" },
      { path: `.review/checks/${id}/test.sh`, text: "#!/bin/sh\n" },
      { path: `.review/checks/${id}/must-flag/pkg/a/a.go`, text: "s.items[k] = v\n" },
      { path: `.review/checks/${id}/must-not-flag/pkg/a/a.go`, text: "s.store(k, v)\n" },
    ],
    results: {
      mustFlag: [{ prNumber: 1, path: "pkg/a/a.go", hits: 1 }],
      mustNotFlag: [{ prNumber: 1, path: "pkg/a/a.go", hits: 0 }],
      defaultBranch: { sha: "d".repeat(40), checked: 4, hits: [{ path: "pkg/d/d.go", line: 3, text: "m.items[k] = 1" }], hitCount: 1 },
    },
    reviewMd: { sha256: sha(REVIEW_MD), delete: del, editedSha256: sha(edited.text) },
    status: "ready",
    ...over,
  };
}
