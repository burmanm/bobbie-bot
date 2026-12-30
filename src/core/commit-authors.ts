/**
 * Whose commits a PR holds (R-10, Q-101). A PR's author does not show who
 * wrote its commits: anyone with write access can push to Dependabot's
 * branch, and a commit's author is whatever its maker typed. Where a
 * `withoutReview` auto-merge rule names `authors`, nobody else looks at the
 * change, so the list has to hold for the commits too: each is authored by a
 * listed account, committed by GitHub itself (`web-flow`) or by a listed
 * account, and carries a signature GitHub verified. GitHub signs a bot's
 * commit only when the request came from that bot and named no other author;
 * a person's own signature makes them the committer.
 *
 * Pure: the PR state job reads the commits from GitHub's API. It says nothing
 * about what changed: that is for the rule's own conditions.
 */

export interface CommitFact {
  sha: string;
  /** The GitHub account of the author and the committer; undefined when GitHub knows none. */
  author?: string | undefined;
  committer?: string | undefined;
  /** GitHub verified the signature (`verification.verified`). */
  verified: boolean;
}

/** GitHub's own committer account, for commits it creates and signs. */
export const GITHUB_COMMITTER = "web-flow";

/** Why the PR's commits do not all come from `authors`; empty when they do. `total` is GitHub's count. */
export function commitProblems(authors: readonly string[], headSha: string, commits: readonly CommitFact[], total: number): string[] {
  if (commits.length === 0) return ["the PR's commits could not be read"];
  if (commits.length !== total) return [`only ${commits.length} of ${total} commits could be read`];
  if (!commits.some((c) => c.sha === headSha)) return ["the commits read do not include the PR's head"];
  const listed = new Set(authors.map((a) => a.toLowerCase()));
  const from = (login: string | undefined) => login !== undefined && listed.has(login.toLowerCase());
  const out: string[] = [];
  for (const c of commits) {
    const sha = c.sha.slice(0, 7);
    if (!from(c.author)) out.push(`commit ${sha} is by ${c.author ?? "an unknown author"}, not in the rule's authors`);
    else if (!c.verified) out.push(`commit ${sha} has no signature GitHub verified`);
    else if (c.committer?.toLowerCase() !== GITHUB_COMMITTER && !from(c.committer)) out.push(`commit ${sha} was committed by ${c.committer ?? "an unknown account"}, not in the rule's authors`);
  }
  return out.length > 3 ? [...out.slice(0, 3), `and ${out.length - 3} more commits`] : out;
}
