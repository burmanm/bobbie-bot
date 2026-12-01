/**
 * The learn job's GitHub calls (R-5; L-1, L-8, C-5).
 *
 * Reads, on a reviewed repository (contents: read, issues: read): the
 * default branch's root `REVIEW.md`, and the issues and PRs labelled
 * `agent/review-learn` (L-8: measured, no duplicates). A read-only client
 * is enough, so a user's token works on a workstation.
 *
 * Writes, on the reports repository (issues: write): the report issue of
 * each reviewed repository, found by its hidden marker on a Bot-authored
 * issue, edited in place, created once. Its state is left as people set it.
 */
import { LEARN_LABEL, learnIssueMarker, type LearnIssue, type ProposalStats } from "../core/index.ts";
import { GitHubApiError, type GitHubClient } from "../platform/github-client.ts";

/** At most this many pages (100 each) of labelled items are read. */
const MAX_LABELLED_PAGES = 10;
const MAX_REVIEW_MD_BYTES = 512 * 1024;
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

function checkRepo(repo: string): string {
  if (!REPO_RE.test(repo)) throw new Error(`invalid repository: ${JSON.stringify(repo)}`);
  return repo;
}

export interface ReviewMdAt {
  /** The default branch's name. */
  branch: string;
  /** The commit read. */
  commit: string;
  /** The file's text; absent when the repository has no root `REVIEW.md`. */
  text?: string;
  /** Git blob SHA of the file, for a later update (L-4 step 7). */
  blobSha?: string;
}

interface RepoJson {
  default_branch?: string;
}
interface BranchJson {
  commit?: { sha?: string };
}
interface ContentJson {
  type?: string;
  sha?: string;
  size?: number;
  encoding?: string;
  content?: string;
}

/** The default branch's root `REVIEW.md` at its current head. */
export async function readReviewMd(client: GitHubClient, repo: string): Promise<ReviewMdAt> {
  checkRepo(repo);
  const info = await client.request<RepoJson>("GET", `repos/${repo}`);
  const branch = info.data?.default_branch;
  if (typeof branch !== "string" || branch === "") throw new Error(`${repo}: no default branch`);
  const head = await client.request<BranchJson>("GET", `repos/${repo}/branches/${encodeURIComponent(branch)}`);
  const commit = head.data?.commit?.sha;
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) throw new Error(`${repo}: cannot read the head of ${branch}`);
  let file: ContentJson | undefined;
  try {
    file = (await client.request<ContentJson>("GET", `repos/${repo}/contents/REVIEW.md?ref=${commit}`)).data;
  } catch (e) {
    if (e instanceof GitHubApiError && e.status === 404) return { branch, commit };
    throw e;
  }
  if (file?.type !== "file" || typeof file.sha !== "string") return { branch, commit };
  if ((file.size ?? 0) > MAX_REVIEW_MD_BYTES) throw new Error(`${repo}: REVIEW.md is larger than ${MAX_REVIEW_MD_BYTES} bytes`);
  if (file.encoding !== "base64" || typeof file.content !== "string") throw new Error(`${repo}: REVIEW.md came without its content`);
  return { branch, commit, text: Buffer.from(file.content, "base64").toString("utf8"), blobSha: file.sha };
}

export interface LabelledItem {
  number: number;
  isPr: boolean;
  state: "open" | "closed";
  merged: boolean;
  /** Authored by a Bot account: the learn job's own. */
  byBot: boolean;
  body: string;
  title: string;
}

interface IssueJson {
  number?: number;
  state?: string;
  title?: string;
  body?: string | null;
  user?: { login?: string; type?: string } | null;
  pull_request?: { merged_at?: string | null } | null;
}

/** Every issue and PR labelled `agent/review-learn` (L-8), newest first. */
export async function listLabelled(client: GitHubClient, repo: string): Promise<LabelledItem[]> {
  checkRepo(repo);
  const items = await client.paginate<IssueJson>(`repos/${repo}/issues?labels=${encodeURIComponent(LEARN_LABEL)}&state=all&sort=created&direction=desc`, MAX_LABELLED_PAGES);
  return items
    .filter((i): i is IssueJson & { number: number } => Number.isSafeInteger(i.number))
    .map((i) => ({
      number: i.number,
      isPr: i.pull_request !== undefined && i.pull_request !== null,
      state: i.state === "open" ? "open" : "closed",
      merged: typeof i.pull_request?.merged_at === "string",
      byBot: i.user?.type === "Bot",
      body: i.body ?? "",
      title: i.title ?? "",
    }));
}

/** L-8 "measured": the learn job's own PRs, merged against closed unmerged. */
export function proposalStats(items: readonly LabelledItem[]): ProposalStats {
  const prs = items.filter((i) => i.isPr && i.byBot);
  const merged = prs.filter((p) => p.merged).length;
  const closedUnmerged = prs.filter((p) => p.state === "closed" && !p.merged).length;
  const stats: ProposalStats = { open: prs.filter((p) => p.state === "open").length, merged, closedUnmerged };
  if (merged + closedUnmerged > 0) stats.acceptance = Math.round((merged / (merged + closedUnmerged)) * 1e6) / 1e6;
  return stats;
}

export interface UpsertResult {
  action: "created" | "updated" | "unchanged";
  number: number;
}

/**
 * Create or edit `repo`'s report issue in `issueRepo`. The issue is the
 * oldest Bot-authored one labelled `agent/review-learn` whose body starts
 * with the marker; edited only when its text differs.
 */
export async function upsertReportIssue(client: GitHubClient, issueRepo: string, repo: string, name: string, issue: LearnIssue): Promise<UpsertResult> {
  checkRepo(issueRepo);
  const marker = learnIssueMarker(repo, name);
  if (!issue.body.startsWith(`${marker}\n`)) throw new Error("the report body does not start with its marker");
  const find = async () => (await listLabelled(client, issueRepo)).filter((i) => !i.isPr && i.byBot && i.body.split("\n", 1)[0] === marker).sort((a, b) => a.number - b.number)[0];
  const existing = await find();
  if (existing === undefined) {
    const created = await client.request<IssueJson>("POST", `repos/${issueRepo}/issues`, {
      body: { title: issue.title, body: issue.body, labels: [LEARN_LABEL] },
      // After an ambiguous failure: created after all? Then do not create a second.
      probe: async () => {
        const again = await find();
        return again === undefined ? undefined : { number: again.number };
      },
    });
    const number = created.data?.number;
    if (!Number.isSafeInteger(number)) throw new Error(`${issueRepo}: creating the report issue returned no number`);
    return { action: "created", number: number! };
  }
  if (existing.body === issue.body && existing.title === issue.title) return { action: "unchanged", number: existing.number };
  await client.request("PATCH", `repos/${issueRepo}/issues/${existing.number}`, { body: { title: issue.title, body: issue.body } });
  return { action: "updated", number: existing.number };
}
