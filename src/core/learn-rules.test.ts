/** Per-REVIEW.md-line data (R-5 step 2; L-6, E-3, RP D5): parsing, citation matching, the window, prune candidates, the spot-check. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { buildLearnReport, LearnReport, renderLearnMarkdown } from "./learn.ts";
import { buildRulesData, matchRule, parseReviewRules, RulesData } from "./learn-rules.ts";
import { assertInert, assertNoCommandLines } from "./markdown-testing.ts";
import { finding, findingOutcome, prOutcomesWith, runRecordWith } from "./test-fixtures.ts";

const REVIEW_MD = `# Review guidance — widget

## What failure looks like here

A caller of \`store\` panics or silently loses a value.

## Focus on

1. Every exported method must be safe to call in any order after \`New\`.
2. Errors from the cache are wrapped with the key
   that failed.
3. Context deadlines are passed to every client call (CI).

## Don't flag

- Style the linter enforces.

\`\`\`
## Not a heading
- not an item
\`\`\`

## Needs a human (a marker, not a finding)

Changed or removed assertions in existing tests.

## Skip these paths

- \`go.sum\`

### Generated

- \`**/zz_generated.go\`

## Limits

- At most 1 Nit per review.
`;

test("lines: headings and top-level items, numbered per heading; fences and continuation lines handled", () => {
  const rules = parseReviewRules(REVIEW_MD);
  assert.deepEqual(
    rules.map((r) => [r.kind, r.label, r.line, r.citable]),
    [
      ["heading", "Review guidance — widget", 1, true],
      ["heading", "What failure looks like here", 3, false],
      ["heading", "Focus on", 7, true],
      ["item", "Focus on 1", 9, true],
      ["item", "Focus on 2", 10, true],
      ["item", "Focus on 3", 12, true],
      ["heading", "Don't flag", 14, false],
      ["item", "Don't flag 1", 16, false],
      ["heading", "Needs a human (a marker, not a finding)", 23, false],
      ["heading", "Skip these paths", 27, false],
      ["item", "Skip these paths 1", 29, false],
      ["heading", "Generated", 31, false],
      ["item", "Generated 1", 33, false],
      ["heading", "Limits", 35, false],
      ["item", "Limits 1", 37, false],
    ],
  );
  assert.equal(rules[4]!.text, "Errors from the cache are wrapped with the key that failed.");
});

test("citations match a heading, a heading and number, or the start of an item's text", () => {
  const rules = parseReviewRules(REVIEW_MD);
  assert.equal(matchRule(rules, "focus on")?.label, "Focus on");
  assert.equal(matchRule(rules, "focus on 2")?.label, "Focus on 2");
  assert.equal(matchRule(rules, "focus on #3")?.label, "Focus on 3");
  assert.equal(matchRule(rules, "errors from the cache are wrapped")?.label, "Focus on 2");
  assert.equal(matchRule(rules, "errors"), undefined, "a short prefix matches nothing");
  assert.equal(matchRule(rules, "focus on 9"), undefined);
  assert.equal(matchRule(rules, ""), undefined);
});

const DAY = 86_400_000;
const day = (n: number) => new Date(Date.parse("2026-08-01T00:00:00Z") + n * DAY).toISOString();

function data(o: { oldestRunDay?: number } = {}) {
  // Runs over 120 days. Focus on 1 cited recently; Focus on 2 only long ago; Focus on 3 never.
  const outcomes = [
    prOutcomesWith(1, [findingOutcome({ runId: "r1", ruleRefs: ["REVIEW.md: Focus on 2"], outcome: "fixed", at: day(1) })]),
    prOutcomesWith(2, [
      findingOutcome({ runId: "r2", ruleRefs: ["REVIEW.md: Focus on 1", "REVIEW.md: Focus on #1"], outcome: "wrong", at: day(100) }),
      findingOutcome({ runId: "r2", ruleRefs: ["AGENTS.md: Conventions"], outcome: undefined, at: undefined }),
    ]),
    prOutcomesWith(3, [
      findingOutcome({ runId: "r3", ruleRefs: ["Focus on 1"], outcome: undefined, signal: undefined, actorRole: undefined, at: undefined }),
      findingOutcome({ runId: "r3", ruleRefs: ["REVIEW.md: Things we removed"], outcome: "intentional", at: day(110) }),
    ]),
  ];
  const records = [
    runRecordWith({ pr: 1, runId: "r1", at: day(o.oldestRunDay ?? 0), findings: [finding({ status: "published", ruleRefs: ["REVIEW.md: Focus on 2"] })] }),
    runRecordWith({ pr: 2, runId: "r2", at: day(99), findings: [finding({ status: "published", ruleRefs: ["REVIEW.md: Focus on 1"] }), finding({ status: "published" })] }),
    runRecordWith({ pr: 3, runId: "r3", at: day(120), findings: [finding({ status: "published", ruleRefs: ["Focus on 1"] }), finding({ status: "refuted", ruleRefs: ["Focus on 3"] })] }),
  ];
  return { reviewMd: REVIEW_MD, sha256: "0".repeat(64), outcomes, records };
}

test("per line: citations, in-window citations, PRs, outcome mix and last citation; other files and unmatched counted", () => {
  const d = buildRulesData(data());
  assert.ok(Value.Check(RulesData, d), JSON.stringify([...Value.Errors(RulesData, d)].slice(0, 3)));
  const line = (label: string) => d.lines.find((l) => l.label === label)!;
  assert.deepEqual(
    { ...line("Focus on 1") },
    {
      label: "Focus on 1",
      kind: "item",
      line: 9,
      text: "Every exported method must be safe to call in any order after `New`.",
      citable: true,
      ci: false,
      citations: 2,
      citationsInWindow: 2,
      prs: 2,
      mix: { fixed: 0, wrong: 1, intentional: 0, notWorthIt: 0, unlabelled: 0, open: 1 },
      lastCited: day(120),
    },
    "two refs to the same line in one finding count once; a citation's time is its run's start",
  );
  assert.equal(line("Focus on 2").citations, 1);
  assert.equal(line("Focus on 2").citationsInWindow, 0);
  assert.equal(line("Focus on 3").ci, true);
  assert.equal(line("Focus on 3").citations, 0, "a dropped finding's citation is not one");
  assert.deepEqual(d.otherFiles, [{ file: "AGENTS.md", count: 1 }]);
  assert.deepEqual(d.unmatched, [{ ref: "things we removed", count: 1 }]);
  assert.deepEqual(d.window, { days: 90, start: day(30), covered: true });
});

test("prune candidates: citable items not cited in the window; never a Don't flag, Skip or Limits line; none without enough history", () => {
  assert.deepEqual(buildRulesData(data()).pruneCandidates, ["Focus on 2", "Focus on 3"]);
  const short = buildRulesData(data({ oldestRunDay: 50 }));
  assert.equal(short.window.covered, false);
  assert.deepEqual(short.pruneCandidates, []);
  assert.deepEqual(buildRulesData({ ...data(), pruneDays: 120 }).pruneCandidates, ["Focus on 3"]);
  assert.deepEqual(buildRulesData({ ...data(), pruneDays: 121 }).pruneCandidates, [], "a window longer than the store's runs");
  assert.throws(() => buildRulesData({ ...data(), pruneDays: 0 }), /invalid prune window/);
});

test("spot-check: the newest runs in the window that published, with the lines their findings cited", () => {
  const d = buildRulesData(data());
  assert.deepEqual(d.spotCheck, [
    { prNumber: 3, runId: "r3", startedAt: day(120), published: 1, lines: ["Focus on 1"], citingNone: 0 },
    { prNumber: 2, runId: "r2", startedAt: day(99), published: 2, lines: ["Focus on 1"], citingNone: 1 },
  ]);
});

test("in the learn report: JSON and Markdown, inert; absent without a REVIEW.md", () => {
  const { outcomes, records } = data();
  const r = buildLearnReport({ name: "main", toolVersion: "0", repos: [{ repo: "o/r", outcomes, metrics: [], reviewMd: REVIEW_MD, records }] });
  assert.ok(Value.Check(LearnReport, r));
  assert.match(r.repos[0]!.rules!.sha256, /^[0-9a-f]{64}$/);
  const md = renderLearnMarkdown(r);
  assert.match(md, /### `REVIEW\.md` lines \(L-6\)/);
  assert.match(md, /\*\*Prune candidates\*\*/);
  assert.match(md, /Lines marked \(CI\)/);
  assert.match(md, /Citations that match no line/);
  assert.match(md, /#### Spot-check/);
  assert.match(md, /¹ In a section that prevents/);
  assertNoCommandLines(md);
  const ours = /^\| ---(?: \| ---)* \|$/;
  assertInert(md.replace(/\[PR \d+( thread)?\]\(https:\/\/github\.com\/o\/r\/pull\/\d+(#discussion_r\d+)?\)/g, "PR").split("\n").filter((l) => !ours.test(l)).join("\n"));
  const without = buildLearnReport({ name: "main", toolVersion: "0", repos: [{ repo: "o/r", outcomes, metrics: [] }] });
  assert.equal(without.repos[0]!.rules, undefined);
  assert.doesNotMatch(renderLearnMarkdown(without), /REVIEW\.md` lines/);
});

test("hostile REVIEW.md text and citations stay code (H-51)", () => {
  const hostile = "[x](https://evil.example) <img src=x> @admin other/repo#1 | a | b |";
  const md = `## Focus on\n\n1. ${hostile}\n\n## ${hostile}\n`;
  const outcomes = [prOutcomesWith(1, [findingOutcome({ ruleRefs: [`REVIEW.md: ${hostile}`, "/approve"] })])];
  const r = buildLearnReport({ name: "main", toolVersion: "0", repos: [{ repo: "o/r", outcomes, metrics: [], reviewMd: md, records: [] }] });
  const out = renderLearnMarkdown(r);
  assertNoCommandLines(out);
  const ours = /^\| ---(?: \| ---)* \|$/;
  assertInert(out.replace(/\[PR \d+( thread)?\]\(https:\/\/github\.com\/o\/r\/pull\/\d+(#discussion_r\d+)?\)/g, "PR").split("\n").filter((l) => !ours.test(l)).join("\n"));
});
