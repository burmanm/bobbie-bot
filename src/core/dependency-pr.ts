/**
 * What stands in for a review under a `withoutReview` auto-merge rule
 * (R-10, Q-101): who made the PR's commits, and what changed inside its
 * dependency files. Pure: the PR state job reads the facts from GitHub's API.
 *
 * - **Commits.** The PR's author does not show who wrote its commits:
 *   anyone with write access can push to Dependabot's branch, and a commit's
 *   author is whatever its maker typed. So every commit must be authored by
 *   the PR's author, committed by GitHub itself (`web-flow`) or by that
 *   account, and carry a signature GitHub verified. GitHub signs a bot's
 *   commit only when the request came from that bot and named no other
 *   author; a person's own signature makes them the committer.
 * - **Files.** Only files this module can look into may merge without a
 *   review: `go.mod` and `go.sum`, modified, not added, removed or renamed.
 *   In `go.mod` only `require`, `go` and `toolchain` may change. A `replace`
 *   directive that is added, changed or removed goes to people, since it can
 *   point a module at other code under the same name; so does any other
 *   directive. One that is already there and stays as it is does no harm.
 *   `go.sum` holds only checksums, which CI's build checks.
 *
 * Another ecosystem is added by adding a check for its files here:
 * `package.json`, say, is a dependency file that also holds commands.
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

const same = (a: string | undefined, b: string) => a !== undefined && a.toLowerCase() === b.toLowerCase();

/** Why the PR's commits do not all come from its author; empty when they do. `total` is GitHub's count. */
export function commitProblems(author: string, headSha: string, commits: readonly CommitFact[], total: number): string[] {
  if (commits.length === 0) return ["the PR's commits could not be read"];
  if (commits.length !== total) return [`only ${commits.length} of ${total} commits could be read`];
  if (!commits.some((c) => c.sha === headSha)) return ["the commits read do not include the PR's head"];
  const out: string[] = [];
  for (const c of commits) {
    const sha = c.sha.slice(0, 7);
    if (!same(c.author, author)) out.push(`commit ${sha} is by ${c.author ?? "an unknown author"}, not ${author}`);
    else if (!c.verified) out.push(`commit ${sha} has no signature GitHub verified`);
    else if (!same(c.committer, GITHUB_COMMITTER) && !same(c.committer, author)) out.push(`commit ${sha} was committed by ${c.committer ?? "an unknown account"}, not by GitHub for ${author}`);
  }
  return out.length > 3 ? [...out.slice(0, 3), `and ${out.length - 3} more commits`] : out;
}

export interface DependencyFileFact {
  path: string;
  /** GitHub's file status: `modified`, `added`, `removed`, `renamed`, … */
  status: string;
  /** For `go.mod`: its text at the merge base and at the head; undefined when it could not be read. */
  before?: string | undefined;
  after?: string | undefined;
}

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Whether `dependencyFileProblems` needs the file's text on both sides. */
export function needsContent(path: string): boolean {
  return nameOf(path) === "go.mod";
}

/** Why the changed files may not merge without a review; empty when they may. */
export function dependencyFileProblems(files: readonly DependencyFileFact[]): string[] {
  const out: string[] = [];
  for (const f of files) {
    const name = nameOf(f.path);
    if (name !== "go.mod" && name !== "go.sum") out.push(`${f.path} cannot be checked without a review (only go.mod and go.sum can)`);
    else if (f.status !== "modified") out.push(`${f.path} is ${f.status}, not modified`);
    else if (name === "go.mod") {
      if (f.before === undefined || f.after === undefined) out.push(`${f.path} could not be read`);
      else {
        const changed = goModOtherChanges(f.before, f.after);
        if (changed.length > 0) out.push(`${f.path} changes ${changed.join(", ")} (only require, go and toolchain may change)`);
      }
    }
  }
  return out.length > 5 ? [...out.slice(0, 5), `and ${out.length - 5} more files`] : out;
}

const VERSION_DIRECTIVES = new Set(["require", "go", "toolchain"]);

/** Every directive of a `go.mod`, one entry per line of a block: `verb rest`, comments and spacing dropped. */
function directives(text: string): Array<{ verb: string; line: string }> {
  const out: Array<{ verb: string; line: string }> = [];
  let block: string | undefined;
  for (const raw of text.split(/\r?\n|\r/)) {
    const line = raw.replace(/\/\/.*$/, "").trim().replace(/\s+/g, " ");
    if (line === "") continue;
    if (block !== undefined) {
      if (line === ")") block = undefined;
      else out.push({ verb: block, line: `${block} ${line}` });
      continue;
    }
    const open = /^(\S+) ?\($/.exec(line);
    if (open) block = open[1]!;
    else out.push({ verb: line.split(" ")[0]!, line });
  }
  return out;
}

/** The directives other than versions that differ between two `go.mod` texts, by verb. */
export function goModOtherChanges(before: string, after: string): string[] {
  const other = (text: string) => {
    const lines = new Map<string, string>();
    // `=>` only occurs in replace; anywhere else the text is not what it seems, so it is compared too.
    for (const d of directives(text)) if (!VERSION_DIRECTIVES.has(d.verb) || d.line.includes("=>")) lines.set(d.line, d.verb);
    return lines;
  };
  const a = other(before);
  const b = other(after);
  const verbs = new Set<string>();
  for (const [line, verb] of a) if (!b.has(line)) verbs.add(verb);
  for (const [line, verb] of b) if (!a.has(line)) verbs.add(verb);
  return [...verbs].sort().map((v) => (/^[a-z]{1,20}$/.test(v) ? v : "an unknown directive"));
}
