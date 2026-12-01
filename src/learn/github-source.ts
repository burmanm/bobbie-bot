/**
 * The harvest's reads from GitHub (O-2): workflow artifacts and runs
 * (`actions: read`), pull requests and their review threads
 * (`pull-requests: read`). Nothing is written.
 */
import type { ReviewThread, ThreadAuthor, ThreadComment } from "../core/index.ts";
import type { GitHubClient } from "../platform/github-client.ts";
import type { ArtifactInfo, HarvestSource, PullInfo, WorkflowRunInfo } from "./harvest.ts";

const MAX_ARTIFACT_PAGES = 100;
const MAX_THREAD_PAGES = 100;

interface ArtifactJson {
  id: number;
  name: string;
  created_at: string;
  expired: boolean;
  workflow_run?: { id?: number } | null;
}

interface ActorJson {
  login?: string;
  __typename?: string;
}

interface CommentJson {
  databaseId?: number | null;
  author?: ActorJson | null;
  authorAssociation?: string;
  body?: string;
  createdAt?: string;
  reactionGroups?: Array<{ content?: string; reactors?: { totalCount?: number } }> | null;
}

interface ThreadsJson {
  repository?: {
    pullRequest?: {
      reviewThreads?: {
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
        nodes?: Array<{
          isResolved?: boolean;
          isOutdated?: boolean;
          resolvedBy?: ActorJson | null;
          comments?: { nodes?: CommentJson[] };
        }>;
      };
    } | null;
  } | null;
}

const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:50,after:$after){
        pageInfo{hasNextPage endCursor}
        nodes{
          isResolved isOutdated
          resolvedBy{login __typename}
          comments(first:100){
            nodes{databaseId author{login __typename} authorAssociation body createdAt reactionGroups{content reactors{totalCount}}}
          }
        }
      }
    }
  }
}`;

function actor(a: ActorJson | null | undefined): ThreadAuthor {
  return { login: a?.login ?? "ghost", type: a?.__typename === "Bot" ? "Bot" : (a?.__typename ?? "User") };
}

export class GitHubHarvestSource implements HarvestSource {
  private readonly client: GitHubClient;
  private readonly repo: string;

  constructor(client: GitHubClient, repo: string) {
    if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new Error(`invalid repository: ${repo}`);
    this.client = client;
    this.repo = repo;
  }

  /** Newest first, as GitHub lists them; stops at the first page that reaches back past `since`. */
  async listArtifacts(since?: string): Promise<ArtifactInfo[]> {
    const out: ArtifactInfo[] = [];
    let next: string | undefined = `repos/${this.repo}/actions/artifacts?per_page=100`;
    for (let page = 0; next !== undefined; page++) {
      if (page >= MAX_ARTIFACT_PAGES) throw new Error(`more than ${MAX_ARTIFACT_PAGES} pages of artifacts; harvest with a later --since`);
      const res: { headers: Headers; data: { artifacts?: ArtifactJson[] } } = await this.client.request("GET", next);
      let older = false;
      for (const a of res.data.artifacts ?? []) {
        if (since !== undefined && a.created_at < since) {
          older = true;
          continue;
        }
        out.push({ id: a.id, name: a.name, createdAt: a.created_at, expired: a.expired, workflowRunId: a.workflow_run?.id ?? 0 });
      }
      if (older) break;
      next = /<([^>]+)>;\s*rel="next"/.exec(res.headers.get("link") ?? "")?.[1];
    }
    return out;
  }

  async getWorkflowRun(id: number): Promise<WorkflowRunInfo> {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error(`artifact has no workflow run`);
    const r = await this.client.get<{ id: number; path?: string; event?: string }>(`repos/${this.repo}/actions/runs/${id}`);
    return { id: r.id, path: r.path ?? "", event: r.event ?? "" };
  }

  async downloadArtifact(id: number, maxBytes: number): Promise<Buffer> {
    return this.client.download(`repos/${this.repo}/actions/artifacts/${id}/zip`, maxBytes);
  }

  async getPull(n: number): Promise<PullInfo> {
    const p = await this.client.get<{ number: number; state: string; user?: { login?: string } | null }>(`repos/${this.repo}/pulls/${n}`);
    return { number: p.number, state: p.state === "open" ? "open" : "closed", author: p.user?.login ?? "ghost" };
  }

  async listReviewThreads(n: number): Promise<ReviewThread[]> {
    const [owner, name] = this.repo.split("/");
    const out: ReviewThread[] = [];
    let after: string | null = null;
    for (let page = 0; ; page++) {
      if (page >= MAX_THREAD_PAGES) throw new Error(`PR ${n}: more than ${MAX_THREAD_PAGES * 50} review threads`);
      const data: ThreadsJson = await this.client.graphql<ThreadsJson>(THREADS_QUERY, { owner, name, number: n, after });
      const threads = data.repository?.pullRequest?.reviewThreads;
      if (threads === undefined) throw new Error(`PR ${n}: not found`);
      for (const t of threads.nodes ?? []) {
        const comments: ThreadComment[] = [];
        for (const c of t.comments?.nodes ?? []) {
          if (typeof c.databaseId !== "number") continue;
          comments.push({ id: String(c.databaseId), author: actor(c.author), association: c.authorAssociation ?? "NONE", body: c.body ?? "", createdAt: c.createdAt ?? "" });
        }
        if (comments.length === 0) continue;
        const groups = t.comments?.nodes?.[0]?.reactionGroups ?? [];
        const count = (content: string) => groups.find((g) => g.content === content)?.reactors?.totalCount ?? 0;
        const thread: ReviewThread = { resolved: t.isResolved === true, outdated: t.isOutdated === true, comments, reactions: { up: count("THUMBS_UP"), down: count("THUMBS_DOWN") } };
        if (t.resolvedBy) thread.resolvedBy = actor(t.resolvedBy);
        out.push(thread);
      }
      if (threads.pageInfo?.hasNextPage !== true || !threads.pageInfo.endCursor) break;
      after = threads.pageInfo.endCursor;
    }
    return out;
  }
}
