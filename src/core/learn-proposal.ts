/**
 * A learn proposal (R-5 step 4; L-4 steps 4–7, Q-7): one narrow edit of the
 * root `REVIEW.md` drafted by the optional `learner` role for one cluster,
 * with its evidence, stored for validation by replay (step 6) and a PR
 * (step 7). The model never decides what is merged: it submits an edit,
 * code applies it, replay checks it, and code owners approve the PR.
 *
 * The edit is one list item, so a proposal is as narrow as L-4 step 5 asks
 * and is applied by code, not written by the model as a whole file:
 *
 * - `add`: a new item at the end of a section's list (a new `##` section
 *   at the end of the file when there is none of that name);
 * - `replace`: one existing item's text, named by its text;
 * - `delete`: one existing item (L-4: edits include deletions).
 *
 * The new text is one line of at most 300 characters, with no heading,
 * fence, HTML comment or control character: it cannot hide a marker or
 * restructure the file. Pure: no I/O.
 */
import { Type, type Static } from "typebox";
import { ClusterFinding, DRAFTABLE_ACTIONS, LEARN_ACTIONS, type LearnAction, MissedLocation } from "./learn.ts";
import { normalizeRuleText } from "./learn-rules.ts";
import { ProposalValidation } from "./learn-validate.ts";
import { OUTCOMES } from "./outcomes.ts";
import { type RulesLevel, rulesLevelDir } from "./rules.ts";
import { RUN_RECORD_TOOL } from "./run-record.ts";
import { Category } from "./schemas.ts";

export const PROPOSAL_SCHEMA_VERSION = 1;
export const MAX_EDIT_TEXT = 300;
const MAX_SECTION = 100;
const MAX_RATIONALE = 1000;
const Id = Type.String({ pattern: "^[0-9a-f]{12}$" });
const Sha256 = Type.String({ pattern: "^[0-9a-f]{64}$" });

export const EDIT_OPS = ["add", "replace", "delete"] as const;
export type EditOp = (typeof EDIT_OPS)[number];

/** What the `learner` submits (the `submit_proposal` tool's parameters). */
export const SubmitProposal = Type.Object(
  {
    op: Type.Enum([...EDIT_OPS, "none"], {
      description: "add a list item, replace or delete one, or none when no change to REVIEW.md is warranted",
    }),
    section: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_SECTION, description: "The heading of the section, as written in REVIEW.md (a new one for add)" })),
    line: Type.Optional(Type.String({ minLength: 1, maxLength: 2000, description: "replace, delete: the existing item's text, as written" })),
    text: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_EDIT_TEXT, description: "add, replace: the new item's text, one line" })),
    rationale: Type.String({ minLength: 1, maxLength: MAX_RATIONALE, description: "Why, from the evidence; goes into the PR description" }),
  },
  { additionalProperties: false },
);
export type SubmitProposal = Static<typeof SubmitProposal>;

export const ProposalEdit = Type.Object(
  {
    op: Type.Enum(EDIT_OPS),
    section: Type.String({ minLength: 1, maxLength: MAX_SECTION }),
    line: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
    text: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_EDIT_TEXT })),
  },
  { additionalProperties: false },
);
export type ProposalEdit = Static<typeof ProposalEdit>;

/**
 * Where a proposal's edit lands when it is not the reviewed repository's
 * root `REVIEW.md` (R-9 step 6): a `REVIEW.md` of the organization's rules
 * repository, `org/REVIEW.md` or `repos/<name>/REVIEW.md`.
 */
export const ProposalTarget = Type.Object(
  {
    repo: Type.String({ pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$" }),
    path: Type.String({ pattern: "^(org|repos/(?!\\.\\.?/)[A-Za-z0-9._-]+)/REVIEW\\.md$" }),
  },
  { additionalProperties: false },
);
export type ProposalTarget = Static<typeof ProposalTarget>;

/** The target in the rules repository for `level` (R-9): `org/REVIEW.md` or `repos/<name>/REVIEW.md`. */
export function rulesProposalTarget(rulesRepo: string, level: RulesLevel, reviewedRepo: string): ProposalTarget {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(rulesRepo)) throw new Error(`not owner/name: ${JSON.stringify(rulesRepo)}`);
  return { repo: rulesRepo, path: `${rulesLevelDir(level, reviewedRepo)}/REVIEW.md` };
}

/** The file a proposal edits, as its PR and prompt name it. */
export function proposalFile(p: { target?: ProposalTarget | undefined }): string {
  return p.target?.path ?? "REVIEW.md";
}

export const PROPOSAL_STATUSES = ["drafted", "declined", "refused"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const LearnProposal = Type.Object(
  {
    tool: Type.Literal(RUN_RECORD_TOOL),
    toolVersion: Type.String(),
    repo: Type.String(),
    /** The learn report's data time it was drafted from. */
    generatedAt: Type.String(),
    kind: Type.Literal("learn-proposal"),
    schemaVersion: Type.Literal(PROPOSAL_SCHEMA_VERSION),
    name: Type.String(),
    /** The cluster's id: one proposal per cluster (L-8 "no duplicates"). */
    id: Id,
    action: Type.Enum(LEARN_ACTIONS),
    cluster: Type.Object(
      {
        kind: Type.Union([Type.Literal("outcomes"), Type.Literal("missed")]),
        outcome: Type.Optional(Type.Enum(OUTCOMES)),
        category: Type.Optional(Category),
        rule: Type.Optional(Type.String()),
        pattern: Type.String(),
        prs: Type.Array(Type.Integer({ minimum: 1 })),
        findings: Type.Array(ClusterFinding),
        missed: Type.Array(MissedLocation),
      },
      { additionalProperties: false },
    ),
    /** The rules repository's file the edit lands in (R-9); absent: the repository's root `REVIEW.md`. */
    target: Type.Optional(ProposalTarget),
    /** The `REVIEW.md` the edit was drafted against; a changed file is not edited (step 7). */
    reviewMd: Type.Object(
      { sha256: Sha256, commit: Type.Optional(Type.String({ pattern: "^[0-9a-f]{40}$" })) },
      { additionalProperties: false },
    ),
    status: Type.Enum(PROPOSAL_STATUSES),
    edit: Type.Optional(ProposalEdit),
    /** SHA-256 of `REVIEW.md` with the edit applied. */
    editedSha256: Type.Optional(Sha256),
    /** The learner's; untrusted text. */
    rationale: Type.Optional(Type.String({ maxLength: MAX_RATIONALE })),
    /** Why there is no edit (refused). */
    detail: Type.Optional(Type.String({ maxLength: 500 })),
    learner: Type.Object(
      {
        model: Type.String(),
        servedModels: Type.Array(Type.String()),
        costUsd: Type.Number({ minimum: 0 }),
        usageComplete: Type.Boolean(),
        outcome: Type.String(),
      },
      { additionalProperties: false },
    ),
    /** Set by validation by replay (L-4 step 6). */
    validation: Type.Optional(ProposalValidation),
  },
  { additionalProperties: false },
);
export type LearnProposal = Static<typeof LearnProposal>;

export const isDraftable = (a: LearnAction) => DRAFTABLE_ACTIONS.includes(a);

// ---- applying an edit -----------------------------------------------------------

export type EditResult = { ok: true; text: string } | { ok: false; reason: string };

const ITEM_RE = /^( {0,1})(?:([-*+])|(\d+)([.)]))\s+(.*)$/;
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** An item's text as compared: whitespace collapsed, a leading list marker the model copied dropped. */
function comparable(s: string): string {
  return squash(s).replace(/^(?:[-*+]|\d+[.)])\s+/, "");
}

function checkText(text: string | undefined, what: string): string | undefined {
  if (text === undefined || text.trim() === "") return `${what} is required`;
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(text)) return `${what} must be one line without control, bidi or zero-width characters`;
  if (text.length > MAX_EDIT_TEXT) return `${what} is longer than ${MAX_EDIT_TEXT} characters`;
  if (/^\s*#/.test(text)) return `${what} must not be a heading`;
  if (/<!--|-->|```|~~~/.test(text)) return `${what} must not hold an HTML comment or a code fence`;
  return undefined;
}

interface Heading {
  line: number;
  level: number;
  norm: string;
  /** Exclusive end of the heading's own text: the next heading, or EOF. */
  end: number;
}

function headings(lines: readonly string[]): Heading[] {
  const out: Heading[] = [];
  let fence: string | undefined;
  lines.forEach((line, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (fence === undefined) fence = f[1]!;
      else if (f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = undefined;
      return;
    }
    if (fence !== undefined) return;
    const h = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (h) out.push({ line: i, level: h[1]!.length, norm: normalizeRuleText(h[2]!), end: lines.length });
  });
  // A section's own list ends at the next heading of any level (a subsection's items are its own).
  for (let i = 0; i < out.length; i++) out[i]!.end = out[i + 1]?.line ?? lines.length;
  return out;
}

interface Item {
  start: number;
  /** Exclusive. */
  end: number;
  bullet?: string;
  n?: number;
  delim?: string;
  indent: string;
  text: string;
}

function items(lines: readonly string[], from: number, to: number): Item[] {
  const out: Item[] = [];
  let cur: Item | undefined;
  let fence: string | undefined;
  for (let i = from; i < to; i++) {
    const line = lines[i]!;
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f !== null || fence !== undefined) {
      if (f !== null && fence === undefined) fence = f[1]!;
      else if (f !== null && f[1]![0] === fence![0] && f[1]!.length >= fence!.length) fence = undefined;
      cur = undefined;
      continue;
    }
    const m = ITEM_RE.exec(line);
    if (m) {
      cur = { start: i, end: i + 1, indent: m[1]!, text: m[5]!, ...(m[2] !== undefined ? { bullet: m[2] } : { n: Number(m[3]), delim: m[4]! }) };
      out.push(cur);
    } else if (cur !== undefined && /^\s+\S/.test(line)) {
      cur.end = i + 1;
      cur.text = `${cur.text} ${line.trim()}`;
    } else if (line.trim() !== "") {
      cur = undefined;
    }
  }
  return out;
}

/** Apply a proposal's edit to `REVIEW.md`'s text; a reason the model can act on when it does not apply. */
export function applyReviewMdEdit(text: string, edit: { op: EditOp; section: string; line?: string | undefined; text?: string | undefined }): EditResult {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(edit.section)) return { ok: false, reason: "section must be a heading's text, one line" };
  const section = squash(edit.section).replace(/^#+\s*/, "");
  if (section === "" || section.length > MAX_SECTION) return { ok: false, reason: "section must be a heading's text, one line" };
  const want = normalizeRuleText(section);
  const matches = headings(lines).filter((h) => h.norm === want);
  if (matches.length > 1) return { ok: false, reason: `REVIEW.md has ${matches.length} sections named ${JSON.stringify(section)}` };
  const join = (ls: string[]) => ls.join("\n").replace(/\n/g, eol);

  if (edit.op === "add") {
    const bad = checkText(edit.text, "text");
    if (bad !== undefined) return { ok: false, reason: bad };
    const newText = squash(edit.text!);
    const h = matches[0];
    if (h === undefined) {
      if (/<!--|-->|`|#/.test(section)) return { ok: false, reason: "a new section's name must be plain text" };
      const body = [...lines];
      while (body.length > 0 && body.at(-1)!.trim() === "") body.pop();
      return { ok: true, text: `${join([...body, "", `## ${section}`, "", `- ${newText}`])}${eol}` };
    }
    const list = items(lines, h.line + 1, h.end);
    if (list.some((it) => comparable(it.text) === comparable(newText))) return { ok: false, reason: "the section already has that item" };
    const last = list.at(-1);
    let at: number;
    let marker: string;
    if (last === undefined) {
      at = h.end;
      while (at > h.line + 1 && lines[at - 1]!.trim() === "") at--;
      marker = "-";
    } else {
      at = last.end;
      marker = last.bullet ?? `${last.n! + 1}${last.delim}`;
    }
    const insert = last === undefined ? ["", `${marker} ${newText}`] : [`${last.indent}${marker} ${newText}`];
    const out = [...lines.slice(0, at), ...insert, ...lines.slice(at)];
    if (last === undefined && at === h.end && h.end < lines.length && lines[h.end]!.trim() !== "") out.splice(at + insert.length, 0, "");
    return { ok: true, text: join(out) };
  }

  const h = matches[0];
  if (h === undefined) return { ok: false, reason: `REVIEW.md has no section named ${JSON.stringify(section)}` };
  if (edit.line === undefined || edit.line.trim() === "") return { ok: false, reason: "line is required: the existing item's text" };
  const list = items(lines, h.line + 1, h.end);
  const target = comparable(edit.line);
  const hit = list.filter((it) => comparable(it.text) === target);
  if (hit.length !== 1) {
    return { ok: false, reason: hit.length === 0 ? `no item in ${JSON.stringify(section)} reads ${JSON.stringify(squash(edit.line).slice(0, 200))}` : "that text names more than one item" };
  }
  const it = hit[0]!;
  if (edit.op === "replace") {
    const bad = checkText(edit.text, "text");
    if (bad !== undefined) return { ok: false, reason: bad };
    const newText = squash(edit.text!);
    if (comparable(newText) === target) return { ok: false, reason: "the new text is the same as the old" };
    const marker = it.bullet ?? `${it.n}${it.delim}`;
    return { ok: true, text: join([...lines.slice(0, it.start), `${it.indent}${marker} ${newText}`, ...lines.slice(it.end)]) };
  }
  // delete: later numbered items of the same list move up by one.
  const out = [...lines];
  for (const later of list.filter((x) => x.start > it.start && x.n !== undefined && it.n !== undefined)) {
    out[later.start] = out[later.start]!.replace(/^( {0,1})(\d+)([.)])/, (_m, sp: string, n: string, d: string) => `${sp}${Number(n) - 1}${d}`);
  }
  out.splice(it.start, it.end - it.start);
  return { ok: true, text: join(out) };
}

/** The edit a submission describes, checked against the text: the edit, or why it does not apply. */
export function proposalEdit(text: string, s: SubmitProposal): { edit: ProposalEdit; edited: string } | { reason: string } {
  if (s.op === "none") return { reason: "none" };
  if (s.section === undefined) return { reason: "section is required" };
  const edit: ProposalEdit = { op: s.op, section: s.section };
  if (s.line !== undefined) edit.line = s.line;
  if (s.text !== undefined) edit.text = s.text;
  if (s.op === "delete" && s.text !== undefined) return { reason: "delete takes no text" };
  if (s.op === "add" && s.line !== undefined) return { reason: "add takes no line; name the section and give the text" };
  const r = applyReviewMdEdit(text, edit);
  return r.ok ? { edit, edited: r.text } : { reason: r.reason };
}
