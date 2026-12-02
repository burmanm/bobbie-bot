/**
 * Learn PRs (R-5 step 6; L-4 step 7, L-8), and check PRs (R-6 step 5; L-5
 * step 5: the check, its fixtures and test added, the line it replaces
 * removed, in one PR, under the same budget and markers). For one reviewed
 * repository:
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
 *
 * R-9 step 6: a proposal whose `target` is a `REVIEW.md` of the rules
 * repository becomes a PR there, only when `rulesRepo` names that
 * repository, with the target file as the one edited and the rules
 * repository's own budget; a marker in either repository stops it.
 */
import { createHash } from "node:crypto";
import {
  applyReviewMdEdit,
  checkMarker,
  CHECKS_DIR,
  type LearnProposal,
  proposalFile,
  renderCheckPr,
  proposalBranch,
  proposalMarker,
  renderProposalPr,
} from "../core/index.ts";
import type { GitHubClient } from "../platform/github-client.ts";
import type { Store } from "../store/index.ts";
import { fileExists, type LabelledItem, listLabelled, openLearnPr, readReviewMd, type ReviewMdAt } from "./learn-github.ts";

export const DEFAULT_MAX_OPEN = 2;

export interface ProposeOptions {
  client: GitHubClient;
  store: Store;
  repo: string;
  /**
   * The organization's rules repository (R-9): a proposal whose target is a
   * file there becomes a PR there, and only when this names it, so a
   * proposal file cannot send the bot to another repository.
   */
  rulesRepo?: string;
  name: string;
  maxOpen?: number;
  serverUrl: string;
  log?: (line: string) => void;
}

export interface ProposeResult {
  repo: string;
  /** `repo` when the PR was opened on another repository than the reviewed one (the rules repository, R-9). */
  opened: Array<{ id: string; number: number; repo?: string }>;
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
  // R-6 step 5: check proposals share the budget and the no-duplicates rule; learn proposals go first.
  const checks = (await o.store.listCheckProposals(o.repo)).filter((c) => c.status === "ready").sort((a, b) => b.prs.length - a.prs.length || (a.id < b.id ? -1 : 1));
  if (ready.length === 0 && checks.length === 0) return result;
  ready.sort((a, b) => b.cluster.prs.length - a.cluster.prs.length || (a.id < b.id ? -1 : 1));

  const labelled = await listLabelled(o.client, o.repo);
  let open = labelled.filter((i) => i.isPr && i.byBot && i.state === "open").length;
  const at = await readReviewMd(o.client, o.repo);
  // R-9: the rules repository's labelled items, open count and files, read once when a proposal targets it.
  let rules: { labelled: LabelledItem[]; open: number; files: Map<string, ReviewMdAt> } | undefined;
  for (const p of ready) {
    const marker = proposalMarker(p.id, p.name);
    const file = proposalFile(p);
    let dest = o.repo;
    let target = at;
    let seen = labelled.find((i) => i.body.includes(marker));
    if (p.target !== undefined) {
      if (o.rulesRepo === undefined || p.target.repo.toLowerCase() !== o.rulesRepo.toLowerCase()) {
        result.skipped.push({ id: p.id, reason: `its target ${p.target.repo} is not the rules repository named with --rules-repo` });
        continue;
      }
      dest = p.target.repo;
      if (rules === undefined) {
        const l = await listLabelled(o.client, dest);
        rules = { labelled: l, open: l.filter((i) => i.isPr && i.byBot && i.state === "open").length, files: new Map() };
      }
      seen ??= rules.labelled.find((i) => i.body.includes(marker));
      if (!rules.files.has(file)) rules.files.set(file, await readReviewMd(o.client, dest, file));
      target = rules.files.get(file)!;
    }
    if (seen !== undefined) {
      result.skipped.push({ id: p.id, reason: `already proposed: ${seen.isPr ? "PR" : "issue"} ${seen.number}, ${seen.merged ? "merged" : seen.state}` });
      continue;
    }
    // L-8's budget is per repository a PR is opened on: the rules repository has its own.
    if ((p.target === undefined ? open : rules!.open) >= max) {
      result.waiting.push(p.id);
      continue;
    }
    if (target.text === undefined || target.blobSha === undefined) {
      result.skipped.push({ id: p.id, reason: `no ${file} on ${dest}@${target.branch} any more` });
      continue;
    }
    if (sha256(target.text) !== p.reviewMd.sha256) {
      result.skipped.push({ id: p.id, reason: `${file} on ${target.branch} changed since drafting; draft and validate again` });
      continue;
    }
    const edited = applyReviewMdEdit(target.text, p.edit!);
    if (!edited.ok || sha256(edited.text) !== p.validation!.editedSha256) {
      result.skipped.push({ id: p.id, reason: "the edit no longer gives the validated text" });
      continue;
    }
    const pr = renderProposalPr(p, { serverUrl: o.serverUrl, commit: target.commit });
    try {
      const r = await openLearnPr(o.client, dest, {
        branch: proposalBranch(p.id),
        base: { branch: target.branch, commit: target.commit },
        files: [{ path: file, text: edited.text, blobSha: target.blobSha }],
        commitMessage: `review-bot learn: ${pr.title.slice(file.length + 2)}`,
        title: pr.title,
        body: pr.body,
      });
      if (p.target === undefined) open++;
      else rules!.open++;
      result.opened.push({ id: p.id, number: r.number, ...(dest === o.repo ? {} : { repo: dest }) });
      log(`learn propose ${o.repo} ${p.id}: opened PR ${dest === o.repo ? "" : `${dest}#`}${r.number}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      result.errors.push({ id: p.id, error: msg });
      log(`learn propose ${o.repo} ${p.id}: failed: ${msg}`);
    }
  }
  for (const c of checks) {
    const seen = labelled.find((i) => i.body.includes(checkMarker(c.id, c.name)));
    if (seen !== undefined) {
      result.skipped.push({ id: c.id, reason: `already proposed: ${seen.isPr ? "PR" : "issue"} ${seen.number}, ${seen.merged ? "merged" : seen.state}` });
      continue;
    }
    if (open >= max) {
      result.waiting.push(c.id);
      continue;
    }
    const files: Array<{ path: string; text: string; blobSha?: string }> = [...c.files];
    if (c.reviewMd.delete !== undefined) {
      if (at.text === undefined || at.blobSha === undefined || sha256(at.text) !== c.reviewMd.sha256) {
        result.skipped.push({ id: c.id, reason: `REVIEW.md on ${at.branch} changed since the check was built; build it again` });
        continue;
      }
      const edited = applyReviewMdEdit(at.text, c.reviewMd.delete);
      if (!edited.ok || sha256(edited.text) !== c.reviewMd.editedSha256) {
        result.skipped.push({ id: c.id, reason: "the REVIEW.md line no longer deletes as built" });
        continue;
      }
      files.push({ path: "REVIEW.md", text: edited.text, blobSha: at.blobSha });
    }
    try {
      if (await fileExists(o.client, o.repo, `${CHECKS_DIR}/${c.id}/check.sh`, at.commit)) {
        result.skipped.push({ id: c.id, reason: "the check's files are already on the default branch" });
        continue;
      }
      const pr = renderCheckPr(c, { serverUrl: o.serverUrl, commit: at.commit });
      const r = await openLearnPr(o.client, o.repo, {
        branch: proposalBranch(c.id),
        base: { branch: at.branch, commit: at.commit },
        files,
        commitMessage: `review-bot learn: check ${c.id} (L-5)`,
        title: pr.title,
        body: pr.body,
      });
      open++;
      result.opened.push({ id: c.id, number: r.number });
      log(`learn propose ${o.repo} check ${c.id}: opened PR ${r.number}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      result.errors.push({ id: c.id, error: msg });
      log(`learn propose ${o.repo} check ${c.id}: failed: ${msg}`);
    }
  }
  return result;
}
