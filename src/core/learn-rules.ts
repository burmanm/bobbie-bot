/**
 * Per-`REVIEW.md`-line data for the learn report (R-5 step 2; L-6, E-3 "Per
 * `REVIEW.md` line: citations and outcome mix", RP D5's spot-check). Pure:
 * the caller supplies the file's text, the outcome records and run records.
 *
 * - **Lines**: every heading of `REVIEW.md`, and each top-level list item
 *   under a heading, numbered from 1 within that heading's own text
 *   (`Focus on 1`), as the method skill cites them. Headings in fenced code
 *   are not headings.
 * - **Citations**: a published finding's `ruleRefs` entries. One naming
 *   another file (`AGENTS.md: …`, a guideline) is counted per file. One
 *   naming `REVIEW.md`, or no file, is matched to a line: the heading's
 *   text; the heading's text and an item number (`Focus on 1`, `Focus on
 *   #1`); or, from 16 characters, the start of an item's text. A citation
 *   that matches nothing is listed with its count, a sign of a renamed
 *   heading or of a model citing what is not there.
 * - **When**: a citation's time is the start of the run that published it
 *   (its run record), else when its outcome was decided.
 * - **Prune candidates** (L-6): items not cited in the window (default 90
 *   days to the newest data), in sections whose lines produce findings.
 *   "Don't flag", "Skip these paths", "Limits", "Needs a human" and "What
 *   failure looks like here" prevent or frame findings and are never cited,
 *   so their lines are not candidates. Nothing is a candidate while the
 *   store's runs do not reach back to the window's start. Owners decide.
 * - **CI-marked lines** (L-3): items whose text says `(CI)`, tracked with
 *   their citations, as candidates for a check.
 * - **Spot-check** (RP D5): the newest runs in the window that published
 *   findings, with the lines their findings cited.
 */
import { Type, type Static } from "typebox";
import type { FindingOutcome, PrOutcomes } from "./outcomes.ts";
import type { RunRecord } from "./run-record.ts";

/** A heading as REVIEW.md parsing compares it: case, emphasis and punctuation ignored. */
export function normalizeRuleText(s: string): string {
  return s
    .replace(/\s+#+\s*$/, "")
    .replace(/[*_`:.]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export interface RuleRef {
  /** The knowledge file named before the heading, as written ("REVIEW.md"); absent when none is named. */
  file?: string;
  /** The heading, normalized. */
  heading: string;
}

/**
 * A finding's `ruleRefs` entry: free text from the model, by the method
 * skill's convention "<file>: <heading>" ("REVIEW.md: Focus on 1").
 */
export function parseRuleRef(ref: string): RuleRef {
  const m = /^\s*([\w./-]*\.md)\s*(?::|#|>|\u2014|-)\s*(.*)$/i.exec(ref);
  if (m !== null) return { file: m[1]!, heading: normalizeRuleText(m[2]!) };
  return { heading: normalizeRuleText(ref) };
}

/** The rule a cluster is keyed by: `<file>: <heading>`, or the heading alone. */
export function ruleKey(ref: string): string | undefined {
  const r = parseRuleRef(ref);
  if (r.heading === "") return undefined;
  return r.file === undefined ? r.heading : `${r.file}: ${r.heading}`;
}

export const DEFAULT_PRUNE_DAYS = 90;
const SPOT_CHECK_RUNS = 5;
const MIN_ITEM_PREFIX = 16;
const MAX_TEXT = 200;
const DAY = 86_400_000;

/** Sections whose lines prevent or frame findings rather than produce them. */
const NOT_CITED = [/^don'?t flag\b/, /^do not flag\b/, /^skip these paths\b/, /^limits\b/, /^needs a human\b/, /^what failure looks like\b/];

const Count = Type.Integer({ minimum: 0 });

export const OutcomeMix = Type.Object(
  { fixed: Count, wrong: Count, intentional: Count, notWorthIt: Count, unlabelled: Count, open: Count },
  { additionalProperties: false },
);
export type OutcomeMix = Static<typeof OutcomeMix>;

export const RuleLine = Type.Object(
  {
    /** `Focus on 1`, or the heading. */
    label: Type.String(),
    kind: Type.Union([Type.Literal("heading"), Type.Literal("item")]),
    /** 1-based line in the file. */
    line: Type.Integer({ minimum: 1 }),
    /** The item's text, or the heading, capped. */
    text: Type.String(),
    /** In a section whose lines produce findings. */
    citable: Type.Boolean(),
    ci: Type.Boolean(),
    citations: Count,
    /** In the prune window. */
    citationsInWindow: Count,
    prs: Count,
    mix: OutcomeMix,
    lastCited: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type RuleLine = Static<typeof RuleLine>;

export const SpotCheckRun = Type.Object(
  {
    prNumber: Type.Integer({ minimum: 1 }),
    runId: Type.String(),
    startedAt: Type.String(),
    published: Count,
    /** Labels of the lines cited, sorted. */
    lines: Type.Array(Type.String()),
    /** Published findings citing no `REVIEW.md` line. */
    citingNone: Count,
  },
  { additionalProperties: false },
);
export type SpotCheckRun = Static<typeof SpotCheckRun>;

export const RulesData = Type.Object(
  {
    /** SHA-256 of the `REVIEW.md` text read. */
    sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    window: Type.Object(
      {
        days: Type.Integer({ minimum: 1 }),
        start: Type.Optional(Type.String()),
        /** The store's runs reach back to the start, so absence of citations means something. */
        covered: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    lines: Type.Array(RuleLine),
    pruneCandidates: Type.Array(Type.String()),
    unmatched: Type.Array(Type.Object({ ref: Type.String(), count: Count }, { additionalProperties: false })),
    otherFiles: Type.Array(Type.Object({ file: Type.String(), count: Count }, { additionalProperties: false })),
    spotCheck: Type.Array(SpotCheckRun),
  },
  { additionalProperties: false },
);
export type RulesData = Static<typeof RulesData>;

export interface ParsedRule {
  label: string;
  kind: "heading" | "item";
  line: number;
  text: string;
  /** Normalized heading of the section (for items: their heading's). */
  heading: string;
  /** Item number within the heading; absent for a heading. */
  n?: number;
  citable: boolean;
}

const cap = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);

/** `REVIEW.md`'s headings and top-level list items, in file order. */
export function parseReviewRules(text: string): ParsedRule[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: ParsedRule[] = [];
  let fence: string | undefined;
  let comment = false;
  const stack: Array<{ level: number; norm: string; citable: boolean }> = [];
  let heading: { norm: string; title: string; citable: boolean; items: number } | undefined;
  let lastItem: ParsedRule | undefined;
  lines.forEach((line, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      const marker = f[1]!;
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      lastItem = undefined;
      return;
    }
    if (fence !== undefined) return;
    if (comment) {
      if (line.includes("-->")) comment = false;
      return;
    }
    if (/^\s*<!--/.test(line) && !line.includes("-->")) {
      comment = true;
      return;
    }
    const h = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const level = h[1]!.length;
      const title = h[2]!.replace(/\s+#+\s*$/, "").trim();
      const norm = normalizeRuleText(title);
      while (stack.length > 0 && stack.at(-1)!.level >= level) stack.pop();
      const citable = !NOT_CITED.some((re) => re.test(norm)) && (stack.at(-1)?.citable ?? true);
      stack.push({ level, norm, citable });
      heading = { norm, title, citable, items: 0 };
      out.push({ label: cap(title), kind: "heading", line: i + 1, text: cap(title), heading: norm, citable });
      lastItem = undefined;
      return;
    }
    if (heading === undefined) return;
    const m = /^ {0,1}(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (m) {
      heading.items++;
      lastItem = {
        label: cap(`${heading.title} ${heading.items}`),
        kind: "item",
        line: i + 1,
        text: cap(m[1]!.replace(/<!--[\s\S]*?-->/g, "").trim()),
        heading: heading.norm,
        n: heading.items,
        citable: heading.citable,
      };
      out.push(lastItem);
    } else if (lastItem !== undefined && /^\s+\S/.test(line)) {
      lastItem.text = cap(`${lastItem.text} ${line.trim()}`);
    } else if (line.trim() !== "") {
      lastItem = undefined;
    }
  });
  return out;
}

/** The line a citation names, if any. */
export function matchRule(rules: readonly ParsedRule[], heading: string): ParsedRule | undefined {
  if (heading === "") return undefined;
  const h = rules.find((r) => r.kind === "heading" && r.heading === heading);
  if (h !== undefined) return h;
  const numbered = /^(.*?)\s*#?\s*(\d+)$/.exec(heading);
  if (numbered !== null) {
    const item = rules.find((r) => r.kind === "item" && r.heading === numbered[1] && r.n === Number(numbered[2]));
    if (item !== undefined) return item;
  }
  if (heading.length >= MIN_ITEM_PREFIX) return rules.find((r) => r.kind === "item" && normalizeRuleText(r.text).startsWith(heading));
  return undefined;
}

const isReviewMd = (file: string) => /(^|\/)review\.md$/i.test(file);

function emptyMix(): OutcomeMix {
  return { fixed: 0, wrong: 0, intentional: 0, notWorthIt: 0, unlabelled: 0, open: 0 };
}

function addTo(mix: OutcomeMix, o: FindingOutcome["outcome"]): void {
  if (o === undefined) mix.open++;
  else if (o === "not-worth-it") mix.notWorthIt++;
  else mix[o]++;
}

export interface RulesInput {
  reviewMd: string;
  sha256: string;
  outcomes: readonly PrOutcomes[];
  records: readonly RunRecord[];
  pruneDays?: number;
}

/** L-6's data for one repository. Deterministic: the window ends at the newest run or outcome. */
export function buildRulesData(input: RulesInput): RulesData {
  const days = input.pruneDays ?? DEFAULT_PRUNE_DAYS;
  if (!Number.isInteger(days) || days < 1) throw new Error(`invalid prune window: ${days}`);
  const rules = parseReviewRules(input.reviewMd);
  const started = new Map<string, string>();
  let newest = -Infinity;
  let oldest = Infinity;
  for (const r of input.records) {
    started.set(r.run.runId, r.run.startedAt);
    const t = Date.parse(r.run.startedAt);
    if (Number.isFinite(t)) {
      newest = Math.max(newest, t);
      oldest = Math.min(oldest, t);
    }
  }
  const when = (f: FindingOutcome) => started.get(f.runId) ?? f.at;
  for (const o of input.outcomes) for (const f of o.findings) {
    const t = Date.parse(when(f) ?? "");
    if (Number.isFinite(t)) newest = Math.max(newest, t);
  }
  const windowStart = Number.isFinite(newest) ? newest - days * DAY : undefined;
  const covered = windowStart !== undefined && oldest <= windowStart;

  const stats = rules.map(() => ({ citations: 0, inWindow: 0, prs: new Set<number>(), mix: emptyMix(), last: "" }));
  const unmatched = new Map<string, number>();
  const other = new Map<string, number>();
  for (const o of input.outcomes) {
    for (const f of o.findings) {
      const t = when(f);
      const inWindow = windowStart !== undefined && t !== undefined && Date.parse(t) >= windowStart;
      const seen = new Set<number>();
      for (const ref of f.ruleRefs ?? []) {
        const r = parseRuleRef(ref);
        if (r.file !== undefined && !isReviewMd(r.file)) {
          other.set(r.file, (other.get(r.file) ?? 0) + 1);
          continue;
        }
        const rule = matchRule(rules, r.heading);
        if (rule === undefined) {
          const key = r.heading === "" ? ref.trim().slice(0, MAX_TEXT) : r.heading.slice(0, MAX_TEXT);
          unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
          continue;
        }
        const i = rules.indexOf(rule);
        if (seen.has(i)) continue;
        seen.add(i);
        const s = stats[i]!;
        s.citations++;
        if (inWindow) s.inWindow++;
        s.prs.add(o.prNumber);
        addTo(s.mix, f.outcome);
        if (t !== undefined && t > s.last) s.last = t;
      }
    }
  }

  const lines: RuleLine[] = rules.map((r, i) => {
    const s = stats[i]!;
    const l: RuleLine = {
      label: r.label,
      kind: r.kind,
      line: r.line,
      text: r.text,
      citable: r.citable,
      ci: r.kind === "item" && /\(CI\)/.test(r.text),
      citations: s.citations,
      citationsInWindow: s.inWindow,
      prs: s.prs.size,
      mix: s.mix,
    };
    if (s.last !== "") l.lastCited = s.last;
    return l;
  });

  // Spot-check (RP D5): the newest runs in the window that published findings.
  const spotCheck: SpotCheckRun[] = [...input.records]
    .filter((r) => r.findings.some((f) => f.status === "published") && (windowStart === undefined || Date.parse(r.run.startedAt) >= windowStart))
    .sort((a, b) => (a.run.startedAt < b.run.startedAt ? 1 : a.run.startedAt > b.run.startedAt ? -1 : a.run.runId < b.run.runId ? 1 : -1))
    .slice(0, SPOT_CHECK_RUNS)
    .map((r) => {
      const published = r.findings.filter((f) => f.status === "published");
      const cited = new Set<string>();
      let none = 0;
      for (const f of published) {
        const matched = (f.ruleRefs ?? [])
          .map(parseRuleRef)
          .filter((x) => x.file === undefined || isReviewMd(x.file))
          .map((x) => matchRule(rules, x.heading))
          .filter((x): x is ParsedRule => x !== undefined);
        if (matched.length === 0) none++;
        for (const m of matched) cited.add(m.label);
      }
      return { prNumber: r.run.prNumber, runId: r.run.runId, startedAt: r.run.startedAt, published: published.length, lines: [...cited].sort(), citingNone: none };
    });

  const window: RulesData["window"] = { days, covered };
  if (windowStart !== undefined) window.start = new Date(windowStart).toISOString();
  return {
    sha256: input.sha256,
    window,
    lines,
    pruneCandidates: covered ? lines.filter((l) => l.kind === "item" && l.citable && l.citationsInWindow === 0).map((l) => l.label) : [],
    unmatched: [...unmatched].map(([ref, count]) => ({ ref, count })).sort((a, b) => b.count - a.count || (a.ref < b.ref ? -1 : 1)),
    otherFiles: [...other].map(([file, count]) => ({ file, count })).sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : 1)),
    spotCheck,
  };
}
