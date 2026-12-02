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
import { type LearnProposal, proposalFile } from "./learn-proposal.ts";
import type { CheckProposal } from "./check-proposal.ts";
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

/**
 * Why a learn PR may not write a repository-relative path, or undefined when
 * it may: each segment of `A-Za-z0-9._-` only, no `.` or `..`, nothing under
 * `.github/` (no workflow edits, Q-63).
 */
export function unwritablePath(path: string): string | undefined {
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(path)) return "only letters, digits, . _ - and / are written";
  if (path.split("/").some((x) => x === "." || x === "..")) return "no . or .. segments";
  if (path === ".github" || path.startsWith(".github/")) return "nothing under .github/";
  return undefined;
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
  return `${proposalFile(p)}: ${OP_TEXT[e.op]} “${section}” (learn ${p.id})`;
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
  const file = proposalFile(p);
  out.push(
    `The review-bot learn job proposes this change to ${codeSpan(file)} (L-4). It comes from a cluster of review outcomes and was checked by replaying the PRs it came from. ` +
      "A code owner decides; nothing learned takes effect until it is merged (Q-7, D-7).",
    "",
  );
  if (p.target !== undefined) {
    out.push(
      `This is the organization's rules repository (R-9). The lesson was learned on ${untrustedCell(p.repo)}; ` +
        (p.target.path === "org/REVIEW.md"
          ? "`org/REVIEW.md` applies to every repository of the organization, so check that it holds beyond that one (L-3 level 5)."
          : `${codeSpan(file)} applies to that repository only.`),
      "",
    );
  }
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
      `${v.costUsd.toFixed(3)} USD. \`baseline\` is the current ${codeSpan(file)}, \`candidate\` this edit. Counts are runs that produced the finding.`,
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

// ---- check PRs (R-6 step 5; L-5 step 5) ------------------------------------------

/** The marker in a check PR's body. */
export function checkMarker(id: string, name: string): string {
  if (!ID_RE.test(id)) throw new Error(`invalid check id: ${JSON.stringify(id)}`);
  if (!NAME_RE.test(name)) throw new Error(`invalid reviewer name: ${JSON.stringify(name)}`);
  return `<!-- review-bot:learn-check id=${id} name=${name} -->`;
}

export function checkTitle(p: CheckProposal): string {
  const where = p.pattern.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 60);
  return `Check: ${p.category} findings in ${where} move to CI${p.reviewMd.delete === undefined ? "" : ", REVIEW.md line removed"} (learn check ${p.id})`;
}

export function renderCheckPr(p: CheckProposal, o: ProposalPrOptions): { title: string; body: string } {
  if (p.status !== "ready") throw new Error(`check ${p.id} is not ready`);
  const dir = `.review/checks/${p.id}`;
  const out: string[] = [checkMarker(p.id, p.name), ""];
  out.push(
    "The review-bot learn job proposes moving a class of review finding from the model to a deterministic check (L-5). " +
      "The bot does not run or host the check: it runs in this repository's CI once wired in. A code owner decides (Q-7).",
    "",
  );
  out.push("## The check", "");
  out.push(
    `${codeSpan(`${dir}/check.sh`)} looks for ${codeSpan(p.spec.pattern)} (\`grep -E\`${p.spec.ignoreCase ? ", ignoring case" : ""}) in ${codeSpan(p.spec.dir)}` +
      `${p.spec.name === undefined ? "" : `, files named ${codeSpan(p.spec.name)}`}. It exits 1 on a hit and prints how many files it checked. ` +
      `${codeSpan(`${dir}/test.sh`)} makes it fail on purpose on ${codeSpan("must-flag/")} and pass on ${codeSpan("must-not-flag/")}.`,
    "",
  );
  out.push("**Wire it in before merging:** add to the repository's check command and CI:", "", "```sh", `sh ${dir}/test.sh && sh ${dir}/check.sh`, "```", "");
  out.push("## Why", "");
  out.push(
    `People fixed ${p.category} findings in ${untrustedCell(p.pattern)} on ${p.prs.length} PR(s)${p.rule === undefined ? "" : `, citing ${untrustedCell(p.rule)}`}; most were marked mechanizable. ` +
      `The reviewer's own saved script found them (${p.scripts.map((s) => `${untrustedCell(s.runId)} ${untrustedCell(s.scriptId)}`).join(", ")}), and a replay showed it reports every flagged line and none of the fixed versions.`,
    "",
  );
  out.push("## Fixtures from history (L-5 step 2)", "");
  const rows = [
    ...p.results.mustFlag.map((r) => [threadLink(o.serverUrl, p.repo, r.prNumber), "must flag", untrustedCell(r.path), String(r.hits)]),
    ...p.results.mustNotFlag.map((r) => [threadLink(o.serverUrl, p.repo, r.prNumber), r.hits === 0 ? "must not flag" : "fixed, still matches: left out", untrustedCell(r.path), String(r.hits)]),
  ];
  out.push(...markdownTable(["PR", "Case", "File", "Hits"], rows));
  out.push("## On the default branch (L-5 step 4)", "");
  const d = p.results.defaultBranch;
  out.push(`Checked ${d.checked} file(s) at ${codeSpan(d.sha.slice(0, 12))}: ${d.hitCount} hit(s).${d.hitCount > 0 ? " Code nobody flagged: probable false positives, or code to fix before the check can gate (readiness work)." : ""}`, "");
  for (const h of d.hits.slice(0, 20)) out.push(`- ${untrustedCell(`${h.path}:${h.line}`)}: ${untrustedCell(h.text.trim())}`);
  if (d.hitCount > 20) out.push(`- and ${d.hitCount - 20} more`);
  if (d.hits.length > 0) out.push("");
  out.push("## `REVIEW.md`", "");
  if (p.reviewMd.delete !== undefined) out.push(`This PR removes the line the check replaces (RP §3.1: when the check exists, the line goes): ${codeSpan(p.reviewMd.delete.line ?? "")}.`, "");
  else out.push(`No line is removed: ${safeText(p.reviewMd.keep ?? "no cited line")}.`, "");
  out.push("Close this PR to reject the check: a closed proposal is not proposed again (L-8).", "");
  return { title: checkTitle(p), body: capMarkdown(out.join("\n"), MAX_ISSUE_BODY, "The check proposal file in the reports repository has everything.") };
}
