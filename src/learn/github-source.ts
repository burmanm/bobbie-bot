/**
 * The harvest's reads from GitHub (O-2): workflow artifacts and runs
 * (`actions: read`), pull requests with their timelines and review threads
 * (`pull-requests: read`). Nothing is written.
 */
import type { PullTimeline, ReviewThread, ThreadAuthor, ThreadComment, TimelineEvent } from "../core/index.ts";
import type { GitHubClient } from "../platform/github-client.ts";
import type { ArtifactInfo, HarvestSource, PullInfo, WorkflowRunInfo } from "./harvest.ts";

const MAX_ARTIFACT_PAGES = 100;
const MAX_THREAD_PAGES = 100;
const MAX_TIMELINE_PAGES = 50;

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
          path?: string | null;
          subjectType?: string | null;
          line?: number | null;
          startLine?: number | null;
          originalLine?: number | null;
          originalStartLine?: number | null;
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
          isResolved isOutdated path subjectType line startLine originalLine originalStartLine
          resolvedBy{login __typename}
          comments(first:100){
            nodes{databaseId author{login __typename} authorAssociation body createdAt reactionGroups{content reactors{totalCount}}}
          }
        }
      }
    }
  }
}`;

export interface TimelineNodeJson {
  __typename?: string;
  createdAt?: string;
  submittedAt?: string | null;
  databaseId?: number | null;
  state?: string;
  author?: ActorJson | null;
  label?: { name?: string } | null;
  requestedReviewer?: { __typename?: string } | null;
  commit?: { oid?: string; committedDate?: string } | null;
  afterCommit?: { oid?: string } | null;
  /** CrossReferencedEvent: the PR or issue that referenced this one. */
  source?: { __typename?: string; number?: number; title?: string; body?: string | null; merged?: boolean; mergedAt?: string | null; repository?: { nameWithOwner?: string } | null } | null;
}

interface PullJson {
  repository?: {
    pullRequest?: {
      number?: number;
      state?: string;
      isDraft?: boolean;
      createdAt?: string;
      mergedAt?: string | null;
      closedAt?: string | null;
      author?: ActorJson | null;
      timelineItems?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: TimelineNodeJson[] };
    } | null;
  } | null;
}

const PULL_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      number state isDraft createdAt mergedAt closedAt author{login __typename}
      timelineItems(first:100,after:$after,itemTypes:[READY_FOR_REVIEW_EVENT,CONVERT_TO_DRAFT_EVENT,LABELED_EVENT,REVIEW_REQUESTED_EVENT,PULL_REQUEST_REVIEW,MERGED_EVENT,CLOSED_EVENT,REOPENED_EVENT,PULL_REQUEST_COMMIT,HEAD_REF_FORCE_PUSHED_EVENT,CROSS_REFERENCED_EVENT]){
        pageInfo{hasNextPage endCursor}
        nodes{
          __typename
          ... on ReadyForReviewEvent{createdAt}
          ... on ConvertToDraftEvent{createdAt}
          ... on LabeledEvent{createdAt label{name}}
          ... on ReviewRequestedEvent{createdAt requestedReviewer{__typename}}
          ... on PullRequestReview{databaseId submittedAt createdAt state author{login __typename}}
          ... on MergedEvent{createdAt}
          ... on ClosedEvent{createdAt}
          ... on ReopenedEvent{createdAt}
          ... on PullRequestCommit{commit{oid committedDate}}
          ... on HeadRefForcePushedEvent{createdAt afterCommit{oid}}
          ... on CrossReferencedEvent{createdAt source{__typename ... on PullRequest{number title body merged mergedAt repository{nameWithOwner}}}}
        }
      }
    }
  }
}`;

/**
 * R-10: a merged PR of the same repository that GitHub's revert button
 * made: title `Revert "…"`, body starting `Reverts <owner/name>#<number>`.
 */
export function revertOf(n: TimelineNodeJson, repo: string, pr: number): TimelineEvent | undefined {
  const src = n.source;
  if (src?.__typename !== "PullRequest" || src.merged !== true || !src.mergedAt || typeof src.number !== "number") return undefined;
  if (src.repository?.nameWithOwner?.toLowerCase() !== repo.toLowerCase()) return undefined;
  if (!(src.title ?? "").startsWith('Revert "')) return undefined;
  const m = /^Reverts ([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)#([0-9]+)\b/.exec((src.body ?? "").trimStart());
  if (m === null || m[1]!.toLowerCase() !== repo.toLowerCase() || Number(m[2]) !== pr) return undefined;
  return { kind: "reverted", at: src.mergedAt, by: src.number };
}

/** One timeline node as an event, or undefined for what the metrics do not use. */
function timelineEvent(n: TimelineNodeJson): TimelineEvent | undefined {
  const at = n.createdAt;
  switch (n.__typename) {
    case "ReadyForReviewEvent":
      return at ? { kind: "ready", at } : undefined;
    case "ConvertToDraftEvent":
      return at ? { kind: "draft", at } : undefined;
    case "MergedEvent":
      return at ? { kind: "merged", at } : undefined;
    case "ClosedEvent":
      return at ? { kind: "closed", at } : undefined;
    case "ReopenedEvent":
      return at ? { kind: "reopened", at } : undefined;
    case "LabeledEvent":
      return at && n.label?.name ? { kind: "labeled", at, label: n.label.name } : undefined;
    case "ReviewRequestedEvent":
      return at ? { kind: "review-requested", at, reviewer: n.requestedReviewer?.__typename ?? "User" } : undefined;
    case "PullRequestReview": {
      // A pending review has no submittedAt; it is not on the PR yet.
      if (!n.submittedAt || typeof n.databaseId !== "number") return undefined;
      return { kind: "review", at: n.submittedAt, id: String(n.databaseId), author: actor(n.author), state: n.state ?? "COMMENTED" };
    }
    case "PullRequestCommit":
      return n.commit?.oid && n.commit.committedDate ? { kind: "commit", at: n.commit.committedDate, sha: n.commit.oid } : undefined;
    case "HeadRefForcePushedEvent":
      return at ? (n.afterCommit?.oid ? { kind: "force-push", at, sha: n.afterCommit.oid } : { kind: "force-push", at }) : undefined;
    default:
      return undefined;
  }
}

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
    const [owner, name] = this.repo.split("/");
    const events: TimelineEvent[] = [];
    let pr: NonNullable<NonNullable<PullJson["repository"]>["pullRequest"]> | undefined;
    let after: string | null = null;
    for (let page = 0; ; page++) {
      if (page >= MAX_TIMELINE_PAGES) throw new Error(`PR ${n}: more than ${MAX_TIMELINE_PAGES * 100} timeline events`);
      const data: PullJson = await this.client.graphql<PullJson>(PULL_QUERY, { owner, name, number: n, after });
      const p = data.repository?.pullRequest;
      if (p == null || typeof p.createdAt !== "string") throw new Error(`PR ${n}: not found`);
      pr ??= p;
      for (const node of p.timelineItems?.nodes ?? []) {
        const e = node.__typename === "CrossReferencedEvent" ? revertOf(node, this.repo, n) : timelineEvent(node);
        if (e !== undefined) events.push(e);
      }
      const info = p.timelineItems?.pageInfo;
      if (info?.hasNextPage !== true || !info.endCursor) break;
      after = info.endCursor;
    }
    const state = pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "open";
    const author = pr.author?.login ?? "ghost";
    const timeline: PullTimeline = { author, state, createdAt: pr.createdAt!, isDraft: pr.isDraft === true, events };
    if (pr.mergedAt) timeline.mergedAt = pr.mergedAt;
    if (pr.closedAt) timeline.closedAt = pr.closedAt;
    return { number: pr.number ?? n, state: state === "open" ? "open" : "closed", author, timeline };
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
        if (typeof t.path === "string" && t.path !== "") {
          // The lines at the commit the comment was written on; none for a comment on the whole file.
          const end = t.originalLine ?? t.line ?? undefined;
          const start = t.originalStartLine ?? t.startLine ?? end;
          thread.location = t.subjectType === "FILE" || end == null || start == null ? { path: t.path } : { path: t.path, startLine: Math.min(start, end), endLine: Math.max(start, end) };
        }
        out.push(thread);
      }
      if (threads.pageInfo?.hasNextPage !== true || !threads.pageInfo.endCursor) break;
      after = threads.pageInfo.endCursor;
    }
    return out;
  }
}
