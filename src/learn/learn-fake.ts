/**
 * A fake GitHub for the learn job's tests (R-5): repositories with a default
 * branch and files, issues and PRs with labels, and the git-data calls a
 * learn PR needs. Records every request. Not imported by production code.
 */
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
    if (r.method === "POST" && rest === "/pulls") {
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
