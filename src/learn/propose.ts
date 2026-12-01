/**
 * Learn PRs (R-5 step 6; L-4 step 7, L-8). For one reviewed repository:
 * each stored proposal that was drafted and validated by a replay with a
 * real model (`pass`, not scripted: E-4) becomes a PR against the default
 * branch, unless
 *
 * - a labelled PR or issue already carries its marker, open or closed
 *   (L-8 "no duplicates": a rejected proposal does not come back);
 * - the review budget is spent: at most `maxOpen` of the bot's learn PRs
 *   open (L-8, default 2); the rest wait in the report;
 * - `REVIEW.md` on the default branch is no longer the one it was drafted
 *   against and validated on: it must be drafted again.
 *
 * The PR is opened by code with the App's token; the model never decides
 * what is merged, and a code owner approves (Q-7).
 */
import { createHash } from "node:crypto";
import {
  applyReviewMdEdit,
  type LearnProposal,
  proposalBranch,
  proposalMarker,
  renderProposalPr,
} from "../core/index.ts";
import type { GitHubClient } from "../platform/github-client.ts";
import type { Store } from "../store/index.ts";
import { listLabelled, openLearnPr, readReviewMd } from "./learn-github.ts";

export const DEFAULT_MAX_OPEN = 2;

export interface ProposeOptions {
  client: GitHubClient;
  store: Store;
  repo: string;
  name: string;
  maxOpen?: number;
  serverUrl: string;
  log?: (line: string) => void;
}

export interface ProposeResult {
  repo: string;
  opened: Array<{ id: string; number: number }>;
  /** Over the review budget: next time. */
  waiting: string[];
  skipped: Array<{ id: string; reason: string }>;
  errors: Array<{ id: string; error: string }>;
}

const sha256 = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

/** Why a stored proposal is not ready for a PR, or undefined when it is. */
export function notReady(p: LearnProposal): string | undefined {
  if (p.status !== "drafted" || p.edit === undefined) return `it is ${p.status}`;
  const v = p.validation;
  if (v === undefined) return "not validated by replay yet (learn validate)";
  if (v.verdict !== "pass") return `its replay was ${v.verdict}`;
  if (v.scripted) return "its replay used the scripted model, which is no evidence (E-4)";
  if (p.editedSha256 !== undefined && v.editedSha256 !== p.editedSha256) return "the replay validated another text";
  return undefined;
}

export async function proposeForRepo(o: ProposeOptions): Promise<ProposeResult> {
  const log = o.log ?? (() => {});
  const max = o.maxOpen ?? DEFAULT_MAX_OPEN;
  const result: ProposeResult = { repo: o.repo, opened: [], waiting: [], skipped: [], errors: [] };
  const ready: LearnProposal[] = [];
  for (const p of await o.store.listProposals(o.repo)) {
    const why = notReady(p);
    if (why === undefined) ready.push(p);
    else if (p.status === "drafted") result.skipped.push({ id: p.id, reason: why });
  }
  if (ready.length === 0) return result;
  ready.sort((a, b) => b.cluster.prs.length - a.cluster.prs.length || (a.id < b.id ? -1 : 1));

  const labelled = await listLabelled(o.client, o.repo);
  let open = labelled.filter((i) => i.isPr && i.byBot && i.state === "open").length;
  const at = await readReviewMd(o.client, o.repo);
  for (const p of ready) {
    const marker = proposalMarker(p.id, p.name);
    const seen = labelled.find((i) => i.body.includes(marker));
    if (seen !== undefined) {
      result.skipped.push({ id: p.id, reason: `already proposed: ${seen.isPr ? "PR" : "issue"} ${seen.number}, ${seen.merged ? "merged" : seen.state}` });
      continue;
    }
    if (open >= max) {
      result.waiting.push(p.id);
      continue;
    }
    if (at.text === undefined || at.blobSha === undefined) {
      result.skipped.push({ id: p.id, reason: `no REVIEW.md on ${at.branch} any more` });
      continue;
    }
    if (sha256(at.text) !== p.reviewMd.sha256) {
      result.skipped.push({ id: p.id, reason: `REVIEW.md on ${at.branch} changed since drafting; draft and validate again` });
      continue;
    }
    const edited = applyReviewMdEdit(at.text, p.edit!);
    if (!edited.ok || sha256(edited.text) !== p.validation!.editedSha256) {
      result.skipped.push({ id: p.id, reason: "the edit no longer gives the validated text" });
      continue;
    }
    const pr = renderProposalPr(p, { serverUrl: o.serverUrl, commit: at.commit });
    try {
      const r = await openLearnPr(o.client, o.repo, {
        branch: proposalBranch(p.id),
        base: { branch: at.branch, commit: at.commit },
        reviewMd: { text: edited.text, blobSha: at.blobSha },
        commitMessage: `review-bot learn: ${pr.title.replace(/^REVIEW\.md: /, "")}`,
        title: pr.title,
        body: pr.body,
      });
      open++;
      result.opened.push({ id: p.id, number: r.number });
      log(`learn propose ${o.repo} ${p.id}: opened PR ${r.number}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      result.errors.push({ id: p.id, error: msg });
      log(`learn propose ${o.repo} ${p.id}: failed: ${msg}`);
    }
  }
  return result;
}
