/**
 * The PR's state after the bots (R-10 step 5, I-1, Q-23): not ready, for
 * people, or to be merged by a rule. Pure and decided from the facts of one
 * head SHA alone, never from which event arrived, so repeated and
 * out-of-order events are harmless (P-1). `src/ci/pr-state.ts` reads the
 * facts and carries the decision out.
 *
 * | State | When | Label | Merge |
 * |---|---|---|---|
 * | `closed` | closed or merged | as it is | as it is |
 * | `not-ready` | draft; required CI not passed; the bot's check missing or unfinished; an Important thread from a bot open | off | the job's own auto-merge and approval withdrawn |
 * | `auto-merge` | a rule with `mode: act` lets this head merge, and nothing but checks holds it | off | approved and merged, see below |
 * | `human` | everything else | on | the job's own auto-merge and approval withdrawn |
 *
 * **A skipped or neutral review is finished** (Q-103): the bots will do no
 * more for that head, whether the author was not authorized, the change is
 * dependency-only or the review could not complete, and only a person can
 * move the PR on. CI is judged here rather than read from the check, so a
 * review skipped because CI failed does not reach people (Q-17).
 *
 * **A review that never reports is not waited for** when a `withoutReview`
 * rule covers the PR (Q-107): it was to merge without one, and where the
 * review cannot start at all (Dependabot under some Actions policies) nobody
 * would hear of a PR the rule cannot merge. CI must then have reported: with
 * neither, the PR may have been pushed a moment ago.
 *
 * **How it merges** (Q-102). GitHub accepts auto-merge only on a PR that
 * cannot merge yet, and a rule passes only once the named CI has. So GitHub
 * auto-merge is used while the base branch still waits for other required
 * checks, and otherwise the job merges the PR itself, naming the head it
 * decided for: GitHub then refuses if the head moved. Either way the base
 * branch's protection applies.
 *
 * **It approves what it merges** (P-8, Q-105), so a branch that requires one
 * approval does not stop a rule. The approval is for the head it was
 * decided for, comes last, and is withdrawn as soon as the PR is no longer
 * to be merged by the rule: on a push, a failed check, a person's change
 * request. One that was withdrawn, by the job or by a person, is not given
 * again on that head; the PR goes to people.
 *
 * **Only the job's own auto-merge is touched.** One that a person turned on
 * is never turned off, and does not decide the label: the PR may be waiting
 * for a person's approval, which is what the label asks for. Nor is a
 * person's approval. GitHub leaves
 * auto-merge on when someone with write access pushes, so a push withdraws
 * it here: the new head is not eligible until its own CI has passed.
 */
import type { AutoMergeVerdict } from "./automerge.ts";

export type PrStateName = "closed" | "not-ready" | "auto-merge" | "human";

export interface PrStateFacts {
  open: boolean;
  draft: boolean;
  headSha: string;
  labels: readonly string[];
  /** The label that hands a PR to people (Q-18). */
  humanLabel: string;
  /**
   * Required CI on this head; `none` when no check is named, so nothing can
   * have passed; `absent` when all are asked for and none reported, as on a
   * PR no workflow runs for. `detail`: the names.
   */
  ci: { state: "passed" | "failed" | "pending" | "none" | "absent"; detail: string };
  /** The bots' checks on this head: every `ai-review/*` one, and the configured reviewer's must exist. */
  check: "missing" | "running" | "completed";
  /** The `withoutReview` rule that covers this PR, whether or not it can merge it (Q-107): a missing check is then not waited for. */
  noReviewRule?: string | undefined;
  /** Unresolved threads a bot opened as Important (I-2 #2). */
  openImportant: number;
  /** The verdict on this head; undefined when the repository has no rules. */
  verdict?: AutoMergeVerdict | undefined;
  /** Why this PR cannot be merged by itself although a rule allows it: configuration, a withdrawn approval, a refusal by GitHub. */
  actProblems: readonly string[];
  /** Checks the base branch requires that have not passed yet: GitHub would not merge now. */
  branchWaitsFor: readonly string[];
  /** The repository's "Allow auto-merge" setting. */
  autoMergeAllowed: boolean;
  /** Auto-merge as GitHub has it now. `ours`: this job turned it on, for `headSha`. */
  autoMerge?: { ours: boolean; headSha?: string | undefined } | undefined;
  /** Heads of the job's own approvals that stand. GitHub keeps one after a push unless the branch dismisses stale reviews. */
  approvals: readonly string[];
}

export interface PrStateDecision {
  state: PrStateName;
  /** Why, one phrase each, for the log and the job summary. */
  reasons: string[];
  label: "add" | "remove" | "keep";
  /**
   * `enable`: GitHub auto-merge on. `renew`: ours, but turned on for an
   * earlier head; off and on again, so its record names this one. `merge`:
   * the job merges this head now.
   */
  merge: "enable" | "renew" | "disable" | "merge" | "keep";
  /** The job's own approving review. */
  approval: "give" | "withdraw" | "keep";
}

export function decidePrState(f: PrStateFacts): PrStateDecision {
  if (!f.open) return { state: "closed", reasons: ["the PR is closed"], label: "keep", merge: "keep", approval: "keep" };
  const labelled = f.labels.some((l) => l.toLowerCase() === f.humanLabel.toLowerCase());
  const running = f.check === "running";
  const rule = f.verdict?.eligible === true && f.verdict.rule?.mode === "act" ? f.verdict.rule : undefined;
  const on = f.autoMerge;
  const mayMerge = rule !== undefined && !f.draft && !running && f.actProblems.length === 0;
  const waits = f.branchWaitsFor.length > 0;
  if (mayMerge && (!waits || f.autoMergeAllowed || on !== undefined)) {
    return {
      state: "auto-merge",
      reasons: [`rule ${rule.id} (${rule.source}) lets it merge`],
      label: labelled ? "remove" : "keep",
      merge: on !== undefined ? (on.ours && on.headSha !== f.headSha ? "renew" : "keep") : waits ? "enable" : "merge",
      approval: f.approvals.includes(f.headSha) ? "keep" : "give",
    };
  }

  const waiting: string[] = [];
  if (f.draft) waiting.push("the PR is a draft");
  if (f.ci.state === "none") waiting.push("no required CI check is named, so none can have passed");
  else if (f.ci.state !== "passed" && f.ci.state !== "absent") waiting.push(`required CI ${f.ci.state === "failed" ? "failed" : "is not finished"}: ${f.ci.detail}`);
  // A rule that may merge now waits for the branch alone: the next check to finish brings the job back.
  if (mayMerge) waiting.push(`rule ${rule.id} lets it merge once the branch's required checks pass: ${f.branchWaitsFor.join(", ")}`);
  else if (f.check === "missing" && (f.noReviewRule === undefined || f.ci.state === "absent")) waiting.push("the bot's check has not reported on this head");
  if (running) waiting.push("a review is not finished");
  if (f.openImportant > 0) waiting.push(`${f.openImportant} open Important thread${f.openImportant === 1 ? "" : "s"} from a bot`);

  const merge = on?.ours === true ? "disable" : "keep";
  const approval = f.approvals.length > 0 ? "withdraw" : "keep";
  const why = rule !== undefined ? f.actProblems.map((p) => `rule ${rule.id} lets it merge, but ${p}`) : [];
  if (waiting.length > 0) return { state: "not-ready", reasons: [...waiting, ...why], label: labelled ? "remove" : "keep", merge, approval };
  // The bots' check finished long after CI would have started: this PR has none.
  const ci = f.ci.state === "absent" ? "no CI ran on this head" : "CI passed";
  const bots = f.check === "missing" ? `rule ${f.noReviewRule} needs no review` : "the bots are done";
  return { state: "human", reasons: [`${ci} and ${bots}`, ...why], label: labelled ? "keep" : "add", merge, approval };
}

const MARK = "Review-bot-auto-merge:";

/**
 * The merge commit's body when a rule merges a PR: the PR's title,
 * as GitHub's own merge commits have it, and a line naming the rule and the
 * head it was decided for. GitHub hands the text back with the auto-merge
 * request, which is how the job knows its own; in the history it says why
 * nobody approved the change.
 */
export function autoMergeCommitBody(title: string, ruleId: string, headSha: string): string {
  const line = title.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim().slice(0, 200);
  return `${line}\n\n${MARK} rule=${ruleId} head=${headSha}`;
}

/** The approving review's text (Q-105): what it rests on, and the line the job knows it by. */
export function approvalBody(ruleId: string, headSha: string): string {
  return `Approved automatically under the auto-merge rule \`${ruleId}\`: this commit meets the rule's conditions and its checks passed. No person has looked at it. The approval is withdrawn if that changes.\n\n${MARK} rule=${ruleId} head=${headSha}`;
}

/** The head an auto-merge request or an approving review of this job is for, from its text, or undefined when it is not the job's. */
export function ownAutoMergeHead(o: { byBot: boolean; text?: string | null | undefined }): string | undefined {
  // By a bot too: a person's request can carry a PR description that holds this line.
  if (!o.byBot) return undefined;
  const last = (o.text ?? "").trimEnd().split(/\r?\n/).at(-1)!;
  return new RegExp(`^${MARK} rule=[A-Za-z0-9._-]+ head=([0-9a-f]{40})$`).exec(last)?.[1];
}
