/**
 * The learn job's pull request (R-5 step 6; L-4 step 7, L-8): title, body
 * and the hidden marker that keeps a proposal from coming back. Pure.
 *
 * The body carries the edit, the learner's rationale, the evidence ("seen
 * in PR 12, 15 and 19", with links to the threads) and the replay's
 * verdict per source PR. Everything that came from a model or a PR thread
 * (the new line, the rationale, replies, paths) is rendered inert (H-51):
 * the line and replies as code spans, the rationale through `safeText`. The
 * only live links are built from checked parts.
 */
import { ACTION_TEXT, capMarkdown, MAX_ISSUE_BODY, threadLink } from "./learn.ts";
import type { LearnProposal } from "./learn-proposal.ts";
import { codeSpan, safeText } from "./markdown.ts";
import { markdownTable, untrustedCell } from "./report.ts";

const ID_RE = /^[0-9a-f]{12}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const MAX_EVIDENCE = 15;

/** The marker in a learn PR's body: one per cluster and reviewer (L-8 "no duplicates"). */
export function proposalMarker(id: string, name: string): string {
  if (!ID_RE.test(id)) throw new Error(`invalid proposal id: ${JSON.stringify(id)}`);
  if (!NAME_RE.test(name)) throw new Error(`invalid reviewer name: ${JSON.stringify(name)}`);
  return `<!-- review-bot:learn-proposal id=${id} name=${name} -->`;
}

/** The branch a proposal is pushed to (L-8 "least privilege": `agent/*` only). */
export function proposalBranch(id: string): string {
  if (!ID_RE.test(id)) throw new Error(`invalid proposal id: ${JSON.stringify(id)}`);
  return `agent/review-learn/${id}`;
}

const OP_TEXT = { add: "add a line to", replace: "change a line in", delete: "remove a line from" } as const;

export function proposalTitle(p: LearnProposal): string {
  const e = p.edit!;
  const section = e.section.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return `REVIEW.md: ${OP_TEXT[e.op]} “${section}” (learn ${p.id})`;
}

export interface ProposalPrOptions {
  serverUrl: string;
  /** The default branch's commit the edit was made on. */
  commit: string;
}

export function renderProposalPr(p: LearnProposal, o: ProposalPrOptions): { title: string; body: string } {
  if (p.edit === undefined || p.validation === undefined) throw new Error(`proposal ${p.id} has no validated edit`);
  const e = p.edit;
  const v = p.validation;
  const out: string[] = [proposalMarker(p.id, p.name), ""];
  out.push(
    `The review-bot learn job proposes this change to \`REVIEW.md\` (L-4). It comes from a cluster of review outcomes and was checked by replaying the PRs it came from. ` +
      "A code owner decides; nothing learned takes effect until it is merged (Q-7, D-7).",
    "",
  );
  out.push("## The edit", "");
  out.push(`In section ${codeSpan(e.section)}:`, "");
  if (e.line !== undefined) out.push(`- ${e.op === "delete" ? "Remove" : "Old"}: ${codeSpan(e.line)}`);
  if (e.text !== undefined) out.push(`- ${e.op === "add" ? "Add" : "New"}: ${codeSpan(e.text)}`);
  out.push("");
  out.push("## Why", "");
  const c = p.cluster;
  out.push(
    c.kind === "missed"
      ? `People found issues in ${untrustedCell(c.pattern)} that the bot did not, on ${c.prs.length} PR(s). Suggested action: ${ACTION_TEXT[p.action]}.`
      : `${c.findings.length} ${c.outcome} finding(s) of category ${c.category}${c.rule === undefined ? "" : `, citing ${untrustedCell(c.rule)}`}, in ${untrustedCell(c.pattern)}, on ${c.prs.length} PR(s). Suggested action: ${ACTION_TEXT[p.action]}.`,
    "",
  );
  if (p.rationale !== undefined) out.push("The learner's rationale (model text):", "", `> ${safeText(p.rationale).split("\n").join("\n> ")}`, "");
  out.push("## Evidence", "");
  if (c.kind === "missed") {
    for (const m of c.missed.slice(0, MAX_EVIDENCE)) out.push(`- ${threadLink(o.serverUrl, p.repo, m.prNumber)}: ${untrustedCell(m.path)}${m.startLine === undefined ? "" : `, line ${m.startLine}`}`);
  } else {
    for (const f of c.findings.filter((x) => x.counted).slice(0, MAX_EVIDENCE)) {
      out.push(`- ${threadLink(o.serverUrl, p.repo, f.prNumber, f.commentId)}: ${untrustedCell(f.path)}, line ${f.startLine}${f.reason === undefined ? "" : `: ${untrustedCell(f.reason)}`}`);
    }
  }
  const total = c.kind === "missed" ? c.missed.length : c.findings.filter((x) => x.counted).length;
  if (total > MAX_EVIDENCE) out.push(`- and ${total - MAX_EVIDENCE} more`);
  out.push("");
  out.push("## Validation by replay (L-4 step 6)", "");
  out.push(
    `Verdict: **${v.verdict}**, ${v.runsPerCase} run(s) per PR and variant, on ${v.at.slice(0, 10)}; models ${v.servedModels.length === 0 ? "–" : v.servedModels.map(untrustedCell).join(", ")}; ` +
      `${v.costUsd.toFixed(3)} USD. \`baseline\` is the current \`REVIEW.md\`, \`candidate\` this edit. Counts are runs that produced the finding.`,
    "",
  );
  const rows = v.cases.flatMap((vc) => [
    ...vc.unwanted.map((u) => [threadLink(o.serverUrl, p.repo, vc.prNumber), "unwanted", `${untrustedCell(u.path)}:${u.startLine}`, `${u.baseline} of ${vc.runs.baseline}`, `${u.candidate} of ${vc.runs.candidate}`]),
    ...vc.keep.map((k) => [threadLink(o.serverUrl, p.repo, vc.prNumber), "fixed, keep", `${untrustedCell(k.path)}:${k.startLine}`, `${k.baseline} of ${vc.runs.baseline}`, `${k.candidate} of ${vc.runs.candidate}`]),
    ...vc.missed.map((m) => [threadLink(o.serverUrl, p.repo, vc.prNumber), "missed, find", `${untrustedCell(m.path)}:${m.startLine}`, `${m.baseline} of ${vc.runs.baseline}`, `${m.candidate} of ${vc.runs.candidate}`]),
  ]);
  if (rows.length > 0) out.push(...markdownTable(["PR", "Finding", "Where", "Baseline", "Candidate"], rows));
  for (const r of v.reasons) out.push(`- ${safeText(r)}`);
  if (v.reasons.length > 0) out.push("");
  out.push(
    "## For the reviewer",
    "",
    `Check that the line is right and no broader than the evidence; judge the replay under E-5. Made on ${codeSpan(o.commit.slice(0, 12))} of the default branch. ` +
      "Close this PR to reject the proposal: a closed proposal is not proposed again (L-8).",
    "",
  );
  return { title: proposalTitle(p), body: capMarkdown(out.join("\n"), MAX_ISSUE_BODY, "The proposal file in the reports repository has everything.") };
}
