/**
 * The eval corpus manifest (R-3 step 5, E-2): the cases a replay runs, as a
 * typed JSON file in `evals/` (or, for private repositories, the reports
 * repository). Pure: the caller reads the file and resolves fixture paths.
 *
 * A case is one PR snapshot and what is known about it:
 *
 * - **source**: either a PR on GitHub at a given head (`repo`, `number`,
 *   `baseSha`, `headSha`, optional `asOf`, E-2 "the head SHA at the time the
 *   comment was made"), or a local fixture directory in the
 *   `FixturePrReader` layout (`pr.json`, `pr.diff`, `head/`, `base/`),
 *   relative to the manifest.
 * - **kind**: `known-bad` (at least one expected issue) or `known-clean`
 *   (none: every published Important finding there is a candidate false
 *   alarm, E-3).
 * - **expected**: each issue's head-side location (path, lines), tag and a
 *   short description. The tag is what the evaluator expects the bot to
 *   call it; "Important hit" (E-3) needs an Important finding.
 * - **labels**: verdicts written back by the evaluator (E-3: "Verdicts can
 *   be written back into the case file as labels"), keyed by the finding's
 *   fingerprint (A-4), which is stable across runs and variants:
 *   `matches` / `not-a-match` an expected issue override the location test
 *   for it; `wrong` means the finding hits nothing; `correct` takes a finding
 *   on a known-clean case out of the false-alarm count.
 * - **splits**: `tune` and/or `held-out`; both by default, which every
 *   report states (E-2: while the set is small every case is in both).
 *
 * A case's knowledge is its base tree's (D-7); a variant may replace it per
 * repository (src/eval/variants.ts). E-2's per-case "knowledge SHA" is not a
 * field yet: a knowledge version under test is a directory in a variant.
 */
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { Category, Tag } from "./schemas.ts";

export const EVAL_CORPUS_SCHEMA_VERSION = 1;

/** Case, issue and corpus ids: lower case, path-safe (they name output directories). */
export const EVAL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const Id = Type.String({ pattern: EVAL_ID_RE.source });
const Sha = Type.String({ pattern: "^[0-9a-f]{40}$" });
const Repo = Type.String({ pattern: "^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$" });
const Line = Type.Integer({ minimum: 1 });
const Text = (max: number) => Type.String({ minLength: 1, maxLength: max });

export const EVAL_CASE_KINDS = ["known-bad", "known-clean"] as const;
export type EvalCaseKind = (typeof EVAL_CASE_KINDS)[number];
export const EVAL_SPLITS = ["tune", "held-out"] as const;
export type EvalSplit = (typeof EVAL_SPLITS)[number];
/** E-2's sources of known-bad cases, most reliable first, and `clean` for known-clean ones. */
export const EVAL_ORIGINS = ["follow-up", "incident", "human-review", "audit", "bot-fixed", "seed", "clean", "fixture"] as const;
export const LABEL_VERDICTS = ["matches", "not-a-match", "correct", "wrong"] as const;
export type LabelVerdict = (typeof LABEL_VERDICTS)[number];

export const ExpectedIssue = Type.Object(
  {
    id: Id,
    /** Head-side path. */
    path: Text(1000),
    startLine: Line,
    /** Default: startLine. */
    endLine: Type.Optional(Line),
    tag: Tag,
    category: Type.Optional(Category),
    description: Text(2000),
  },
  { additionalProperties: false },
);
export type ExpectedIssue = Static<typeof ExpectedIssue>;

export const FixtureSource = Type.Object(
  {
    /** Directory relative to the manifest: pr.json, pr.diff, head/, base/ (FixturePrReader). */
    fixture: Text(1000),
  },
  { additionalProperties: false },
);
export type FixtureSource = Static<typeof FixtureSource>;

export const PrSource = Type.Object(
  {
    repo: Repo,
    number: Type.Integer({ minimum: 1 }),
    /** The merge base the PR's diff was taken from at that head; the replay checks it. */
    baseSha: Sha,
    headSha: Sha,
    /** Cutoff for comments and history instead of the head's commit time (ISO 8601). */
    asOf: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$" })),
  },
  { additionalProperties: false },
);
export type PrSource = Static<typeof PrSource>;

export const CaseLabel = Type.Object(
  {
    /** The finding's fingerprint (A-4), as the eval report lists it. */
    fingerprint: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    verdict: Type.Enum(LABEL_VERDICTS),
    /** The expected issue a `matches` / `not-a-match` verdict is about. */
    expected: Type.Optional(Id),
    by: Type.Optional(Text(200)),
    note: Type.Optional(Text(2000)),
  },
  { additionalProperties: false },
);
export type CaseLabel = Static<typeof CaseLabel>;

export const EvalCase = Type.Object(
  {
    id: Id,
    kind: Type.Enum(EVAL_CASE_KINDS),
    source: Type.Union([FixtureSource, PrSource]),
    /** Default: both (E-2). */
    splits: Type.Optional(Type.Array(Type.Enum(EVAL_SPLITS), { minItems: 1, maxItems: 2, uniqueItems: true })),
    expected: Type.Optional(Type.Array(ExpectedIssue, { maxItems: 50 })),
    labels: Type.Optional(Type.Array(CaseLabel, { maxItems: 500 })),
    origin: Type.Optional(
      Type.Object(
        {
          kind: Type.Enum(EVAL_ORIGINS),
          /** e.g. the follow-up PR, the incident, the review comment. */
          ref: Type.Optional(Text(500)),
          /** The owner who confirmed the bug and its location (RP 6.2). */
          confirmedBy: Type.Optional(Text(200)),
        },
        { additionalProperties: false },
      ),
    ),
    note: Type.Optional(Text(2000)),
  },
  { additionalProperties: false },
);
export type EvalCase = Static<typeof EvalCase>;

export const EvalCorpus = Type.Object(
  {
    schemaVersion: Type.Literal(EVAL_CORPUS_SCHEMA_VERSION),
    name: Id,
    description: Type.Optional(Text(2000)),
    cases: Type.Array(EvalCase, { minItems: 1, maxItems: 1000 }),
  },
  { additionalProperties: false },
);
export type EvalCorpus = Static<typeof EvalCorpus>;

export const isFixtureSource = (s: EvalCase["source"]): s is FixtureSource => "fixture" in s;
export const caseSplits = (c: EvalCase): readonly EvalSplit[] => c.splits ?? EVAL_SPLITS;
export const issueEnd = (e: ExpectedIssue): number => e.endLine ?? e.startLine;

/** A head-side path as the pipeline records it: relative, `/`-separated, no `.` or `..` segments. */
function cleanPath(p: string): boolean {
  return !p.startsWith("/") && !p.includes("\\") && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

/**
 * Check a parsed manifest: the schema, then what a schema cannot say. Returns
 * the problems, each with the JSON path it is about; empty when valid.
 */
export function corpusProblems(data: unknown): string[] {
  if (!Value.Check(EvalCorpus, data)) {
    return [...Value.Errors(EvalCorpus, data)].slice(0, 20).map((e) => `${e.instancePath || "/"}: ${e.message}`);
  }
  const problems: string[] = [];
  const ids = new Set<string>();
  data.cases.forEach((c, i) => {
    const at = `/cases/${i}`;
    if (ids.has(c.id)) problems.push(`${at}/id: duplicate case id ${c.id}`);
    ids.add(c.id);
    const expected = c.expected ?? [];
    if (c.kind === "known-bad" && expected.length === 0) problems.push(`${at}/expected: a known-bad case needs at least one expected issue`);
    if (c.kind === "known-clean" && expected.length > 0) problems.push(`${at}/expected: a known-clean case has no expected issues`);
    if (isFixtureSource(c.source) && (c.source.fixture.startsWith("/") || /^[A-Za-z]:/.test(c.source.fixture))) {
      problems.push(`${at}/source/fixture: give a path relative to the manifest`);
    }
    const issueIds = new Set<string>();
    expected.forEach((e, j) => {
      if (issueIds.has(e.id)) problems.push(`${at}/expected/${j}/id: duplicate issue id ${e.id}`);
      issueIds.add(e.id);
      if (!cleanPath(e.path)) problems.push(`${at}/expected/${j}/path: a relative head-side path without . or .. segments`);
      if (issueEnd(e) < e.startLine) problems.push(`${at}/expected/${j}/endLine: before startLine`);
    });
    (c.labels ?? []).forEach((l, j) => {
      const needsIssue = l.verdict === "matches" || l.verdict === "not-a-match";
      if (needsIssue && l.expected === undefined) problems.push(`${at}/labels/${j}/expected: a ${l.verdict} label names the expected issue`);
      if (!needsIssue && l.expected !== undefined) problems.push(`${at}/labels/${j}/expected: only matches and not-a-match labels name an issue`);
      if (l.expected !== undefined && !issueIds.has(l.expected)) problems.push(`${at}/labels/${j}/expected: no expected issue ${l.expected} in this case`);
    });
  });
  return problems;
}
