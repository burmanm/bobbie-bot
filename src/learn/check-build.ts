/**
 * Building a check proposal (R-6 step 4; L-5 steps 1–4) from a detector
 * script that held on its fixtures: the check script and its test, the
 * fixture files (the flagged files as must-flag, the fixed files the check
 * passes as must-not-flag), the in-process results on them and over the
 * default branch, and the `REVIEW.md` line the check replaces. Nothing runs
 * but the in-process evaluation: the generated script is for the
 * repository's CI, after a person approves its PR.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  applyReviewMdEdit,
  CHECK_PROPOSAL_SCHEMA_VERSION,
  type CheckCandidate,
  type CheckFixture,
  type CheckProposal,
  CHECKS_DIR,
  checkId,
  checkScript,
  checkSpec,
  type CheckSpec,
  checkTestScript,
  type GrepSpec,
  inScope,
  matchRule,
  parseReviewRules,
  parseRuleRef,
  RUN_RECORD_TOOL,
  runCheck,
  type ScriptHold,
  unwritablePath,
} from "../core/index.ts";
import { readInside } from "../pipeline/knowledge.ts";
import type { TreeCache } from "./trees.ts";

const MAX_FIXTURE_BYTES = 64 * 1024;
const MAX_SCANNED_FILES = 20_000;
const MAX_LISTED_HITS = 50;
const sha256 = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

/** The files of a tree the check scans, as repository-relative path → text; symlinks and large files left out. */
export function scopedFiles(root: string, spec: CheckSpec): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (rel: string) => {
    if (out.size >= MAX_SCANNED_FILES) return;
    let names: string[];
    try {
      names = readdirSync(join(root, rel)).sort();
    } catch {
      return;
    }
    for (const n of names) {
      const path = rel === "" ? n : `${rel}/${n}`;
      if (n === ".git" || path === ".review") continue;
      const st = lstatSync(join(root, path));
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(path);
      else if (st.isFile() && inScope(spec, path)) {
        const text = readInside(root, path);
        if (text !== undefined) out.set(path, text);
      }
    }
  };
  walk(spec.dir === "." ? "" : spec.dir);
  return out;
}

export interface BuildCheckOptions {
  repo: string;
  name: string;
  toolVersion: string;
  generatedAt: string;
  candidate: CheckCandidate;
  hold: ScriptHold;
  /** The detector's searches (from the census). */
  greps: readonly GrepSpec[];
  fixtures: readonly CheckFixture[];
  trees: TreeCache;
  /** The default branch's head in the clone. */
  mainSha: string;
}

export async function buildCheck(o: BuildCheckOptions): Promise<CheckProposal> {
  const c = o.candidate;
  const id = checkId(c.id, o.hold.sourceSha256);
  const mainTree = await o.trees.tree(o.mainSha);
  const reviewMd = readInside(mainTree, "REVIEW.md") ?? "";
  const p: CheckProposal = {
    tool: RUN_RECORD_TOOL,
    toolVersion: o.toolVersion,
    repo: o.repo,
    generatedAt: o.generatedAt,
    kind: "learn-check",
    schemaVersion: CHECK_PROPOSAL_SCHEMA_VERSION,
    name: o.name,
    id,
    clusterId: c.id,
    category: c.category,
    ...(c.rule === undefined ? {} : { rule: c.rule }),
    pattern: c.pattern,
    prs: c.prs,
    scripts: o.hold.scripts,
    spec: { pattern: "", dir: ".", ignoreCase: false },
    files: [],
    results: { mustFlag: [], mustNotFlag: [], defaultBranch: { sha: o.mainSha, checked: 0, hits: [], hitCount: 0 } },
    reviewMd: { sha256: sha256(reviewMd) },
    status: "refused",
  };
  const refuse = (why: string) => ((p.detail = why), p);
  if (!o.hold.holds) return refuse(`the detector does not hold: ${o.hold.reason}`);
  if (o.greps.length !== 1) return refuse(`the detector makes ${o.greps.length} searches; a check is made from one`);
  const spec = checkSpec(o.greps[0]!);
  if ("refused" in spec) return refuse(spec.refused);
  p.spec = { pattern: spec.pattern, dir: spec.dir, ...(spec.name === undefined ? {} : { name: spec.name }), ignoreCase: spec.ignoreCase };

  // Fixtures (L-5 step 2) as files, and the check run on them (step 3).
  const mustFlag = new Map<string, string>();
  const mustNotFlag = new Map<string, string>();
  const dir = `${CHECKS_DIR}/${id}`;
  for (const f of o.fixtures.filter((x) => (x.flagged.lines ?? []).length > 0)) {
    const why = unwritablePath(`${dir}/must-flag/${f.path}`);
    if (why !== undefined) return refuse(`the fixture path ${JSON.stringify(f.path)} cannot be written by a learn PR: ${why}`);
  }
  for (const f of o.fixtures.filter((x) => (x.flagged.lines ?? []).length > 0)) {
    const flagged = await o.trees.file(f.flagged.sha, f.path);
    if (flagged !== undefined && Buffer.byteLength(flagged) <= MAX_FIXTURE_BYTES && inScope(spec, f.path) && !mustFlag.has(f.path)) {
      const hits = runCheck(spec, new Map([[f.path, flagged]])).hits.length;
      p.results.mustFlag.push({ prNumber: f.prNumber, path: f.path, hits });
      if (hits > 0) mustFlag.set(f.path, flagged);
    }
    if (f.fixed !== undefined && f.fixed.exists !== false) {
      const fixed = await o.trees.file(f.fixed.sha, f.path);
      if (fixed !== undefined && Buffer.byteLength(fixed) <= MAX_FIXTURE_BYTES && !mustNotFlag.has(f.path)) {
        const hits = runCheck(spec, new Map([[f.path, fixed]])).hits.length;
        p.results.mustNotFlag.push({ prNumber: f.prNumber, path: f.path, hits });
        // Only a fixed file the check passes as a whole is a fixture: the test runs the check on the directory.
        if (hits === 0) mustNotFlag.set(f.path, fixed);
      }
    }
  }
  if (p.results.mustFlag.some((r) => r.hits === 0)) return refuse("the check finds nothing in a flagged file");
  if (mustFlag.size === 0) return refuse("no flagged file to keep as a must-flag fixture");
  if (mustNotFlag.size === 0) return refuse("no fixed file the check passes: it cannot be shown to stop flagging");

  // L-5 step 4: over the default branch; hits there are probable false positives.
  const scan = runCheck(spec, scopedFiles(mainTree, spec));
  p.results.defaultBranch = { sha: o.mainSha, checked: scan.checked, hits: scan.hits.slice(0, MAX_LISTED_HITS).map((h) => ({ ...h, text: h.text.slice(0, 300) })), hitCount: scan.hits.length };

  // L-5 step 5: the REVIEW.md line the check replaces.
  const ref = c.rule === undefined ? undefined : parseRuleRef(c.rule);
  const rule = ref === undefined || (ref.file !== undefined && !/(^|\/)review\.md$/i.test(ref.file)) ? undefined : matchRule(parseReviewRules(reviewMd), ref.heading);
  if (rule === undefined) p.reviewMd.keep = c.rule === undefined ? "the findings cite no REVIEW.md line" : "the cited rule is not a line of the default branch's REVIEW.md";
  else if (rule.kind === "heading") p.reviewMd.keep = "the cited rule is a whole section; an owner decides what to remove";
  else {
    const edit = { op: "delete" as const, section: rule.heading, line: rule.text };
    const applied = applyReviewMdEdit(reviewMd, edit);
    if (applied.ok) {
      p.reviewMd.delete = edit;
      p.reviewMd.editedSha256 = sha256(applied.text);
    } else {
      p.reviewMd.keep = `the cited line cannot be removed mechanically: ${applied.reason}`;
    }
  }

  const about = `${c.category} findings in ${c.pattern}${c.rule === undefined ? "" : ` (${c.rule})`}`;
  p.files = [
    { path: `${dir}/check.sh`, text: checkScript(id, spec, about) },
    { path: `${dir}/test.sh`, text: checkTestScript(id) },
    ...[...mustFlag].map(([path, text]) => ({ path: `${dir}/must-flag/${path}`, text })),
    ...[...mustNotFlag].map(([path, text]) => ({ path: `${dir}/must-not-flag/${path}`, text })),
  ];
  p.status = "ready";
  return p;
}
