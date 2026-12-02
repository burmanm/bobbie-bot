/** The learn job's cluster report (R-5 step 1; L-4 steps 1–4, L-5, L-8): clusters, thresholds, determinism, inert Markdown. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { buildLearnReport, type LearnInput, LearnReport, learnReportFor, locationPattern, renderLearnMarkdown, threadLink } from "./learn.ts";
import { parseRuleRef, ruleKey } from "./learn-rules.ts";
import { assertInert, assertNoCommandLines } from "./markdown-testing.ts";
import type { FindingOutcome } from "./outcomes.ts";
import { findingOutcome, prMetricsRecord, prOutcomesWith } from "./test-fixtures.ts";

const outcome = findingOutcome;
const prWith = prOutcomesWith;

const wrongCache = (role: FindingOutcome["actorRole"] = "maintainer", over: Parameters<typeof findingOutcome>[0] = {}) =>
  outcome({ ruleRefs: ["REVIEW.md: Focus on 1"], actorRole: role, ...over });

function fixture(): LearnInput {
  return {
    name: "main",
    toolVersion: "0.0.0",
    repos: [
      {
        repo: "o/r",
        outcomes: [
          // wrong × 3 PRs by maintainers: a cluster. PR 4's contributor reply is recorded, not counted.
          prWith(1, [wrongCache(), outcome({ outcome: "fixed", signal: "resolved-after-change", actorRole: "maintainer", mechanizable: true, path: "api/v1/t.go", category: "compatibility" })]),
          prWith(2, [wrongCache("maintainer", { path: "pkg/b/y.go" }), outcome({ outcome: "fixed", signal: "bot-verified-fixed", actorRole: "bot", mechanizable: true, path: "api/v1/u.go", category: "compatibility" })]),
          prWith(3, [wrongCache("maintainer", { reason: "[x](https://evil.test) @someone /approve" }), outcome({ outcome: "fixed", signal: "resolved-after-change", mechanizable: true, path: "api/v2/v.go", category: "compatibility" })]),
          prWith(4, [wrongCache("contributor"), outcome({ outcome: undefined, signal: undefined, actorRole: undefined, at: undefined })]),
          // intentional on 3 PRs, but one by a contributor: below the threshold.
          prWith(5, [outcome({ outcome: "intentional", path: "cmd/main.go", ruleRefs: undefined })]),
          prWith(6, [outcome({ outcome: "intentional", path: "cmd/run.go", ruleRefs: undefined })]),
          prWith(7, [outcome({ outcome: "intentional", path: "cmd/x.go", ruleRefs: undefined, actorRole: "contributor" })]),
        ],
        metrics: [
          ...[10, 11, 12].map((n) =>
            prMetricsRecord({
              prNumber: n,
              state: "merged",
              timings: { endedAt: `2026-11-2${n - 10}T10:00:00Z`, authorTurnaroundMs: [], backToAuthor: 0 },
              missed: { count: 1, droppedNearby: n === 10 ? 1 : 0, locations: [{ path: `internal/s${n}.go`, startLine: 7, endLine: 9, droppedNearby: n === 10 }] },
            }),
          ),
          prMetricsRecord({ prNumber: 13, state: "open", missed: { count: 1, droppedNearby: 0, locations: [{ path: "internal/open.go", droppedNearby: false }] } }),
        ],
      },
    ],
  };
}

test("location patterns: first directory and kind of file", () => {
  assert.equal(locationPattern("pkg/reconcile/racks.go"), "pkg/**/*.go");
  assert.equal(locationPattern("pkg/reconcile/racks_test.go"), "pkg/**/*_test.go");
  assert.equal(locationPattern("src/a/b.test.ts"), "src/**/*.test.ts");
  assert.equal(locationPattern("README.md"), "*.md");
  assert.equal(locationPattern("Makefile"), "Makefile");
  assert.equal(locationPattern("build/.env"), "build/**/.env");
});

test("rule references: file and heading, normalized", () => {
  assert.deepEqual(parseRuleRef("REVIEW.md: Focus on 1"), { file: "REVIEW.md", heading: "focus on 1" });
  assert.deepEqual(parseRuleRef("AGENTS.md — **Conventions**"), { file: "AGENTS.md", heading: "conventions" });
  assert.deepEqual(parseRuleRef("Don't flag"), { heading: "don't flag" });
  assert.equal(ruleKey("review.md:  Focus  on 1."), "review.md: focus on 1");
  assert.equal(ruleKey("  "), undefined);
});

test("clusters: same outcome, category, rule and place; the threshold counts maintainers' replies only (L-8)", () => {
  const r = buildLearnReport(fixture());
  assert.ok(Value.Check(LearnReport, r), JSON.stringify([...Value.Errors(LearnReport, r)].slice(0, 3)));
  const repo = r.repos[0]!;
  assert.deepEqual(repo.selected, { outcomes: 10, counted: 8, missed: 3, prs: 10 });

  const wrong = repo.clusters.find((c) => c.outcome === "wrong")!;
  assert.equal(wrong.rule, "REVIEW.md: focus on 1");
  assert.equal(wrong.pattern, "pkg/**/*.go");
  assert.deepEqual(wrong.prs, [1, 2, 3]);
  assert.deepEqual(wrong.prsAll, [1, 2, 3, 4]);
  assert.deepEqual(wrong.findings, { total: 4, counted: 3, mechanizable: 0 });
  assert.equal(wrong.meetsThreshold, true);
  assert.equal(wrong.action, "clarify-or-dont-flag");
  assert.equal(wrong.listed.find((f) => f.prNumber === 4)?.counted, false);

  const intentional = repo.clusters.find((c) => c.outcome === "intentional")!;
  assert.equal(intentional.rule, undefined);
  assert.deepEqual(intentional.prs, [5, 6]);
  assert.equal(intentional.meetsThreshold, false, "a contributor's reply does not make the third PR");
  assert.equal(intentional.action, "dont-flag");

  // Fixed by anyone counts: a bot's "Verified fixed" too. Mostly mechanizable and the group mostly fixed: a check candidate (L-5).
  const fixed = repo.clusters.find((c) => c.outcome === "fixed")!;
  assert.equal(fixed.pattern, "api/**/*.go");
  assert.deepEqual(fixed.prs, [1, 2, 3]);
  assert.equal(fixed.action, "check-candidate");
  assert.equal(fixed.groupFixedShare, 1);

  // Threshold clusters first.
  assert.deepEqual(repo.clusters.map((c) => c.meetsThreshold), [true, true, false]);

  // Missed issues by place; open PRs are left out.
  assert.equal(repo.missed.length, 1);
  assert.deepEqual(repo.missed[0]!.prs, [10, 11, 12]);
  assert.equal(repo.missed[0]!.pattern, "internal/**/*.go");
  assert.equal(repo.missed[0]!.droppedNearby, 1);
  assert.equal(repo.missed[0]!.meetsThreshold, true);
});

test("a fixed cluster is a check candidate only when mostly mechanizable and its group mostly fixed", () => {
  const input = fixture();
  const fixedPlain = [1, 2, 3].map((n) => prWith(n, [outcome({ outcome: "fixed", mechanizable: false, path: "web/a.ts" })]));
  const notMostlyFixed = [4, 5, 6].map((n) =>
    prWith(n, [outcome({ outcome: "fixed", mechanizable: true, path: "lib/a.ts" }), outcome({ outcome: "wrong", path: "lib/b.ts" }), outcome({ outcome: "wrong", path: "lib/c.ts" })]),
  );
  const r = buildLearnReport({ ...input, repos: [{ repo: "o/r", outcomes: [...fixedPlain, ...notMostlyFixed], metrics: [] }] });
  const web = r.repos[0]!.clusters.find((c) => c.pattern === "web/**/*.ts")!;
  assert.equal(web.action, "none");
  const lib = r.repos[0]!.clusters.find((c) => c.pattern === "lib/**/*.ts" && c.outcome === "fixed")!;
  assert.equal(lib.groupFixedShare, 0.333333);
  assert.equal(lib.action, "none");
});

test("since selects outcomes decided from then on and PRs ended from then on", () => {
  const r = buildLearnReport({ ...fixture(), since: "2026-11-21" });
  assert.equal(r.since, "2026-11-21");
  assert.equal(r.repos[0]!.selected.outcomes, 0);
  assert.deepEqual(r.repos[0]!.missed[0]!.prs, [11, 12]);
  assert.equal(r.repos[0]!.missed[0]!.meetsThreshold, false);
  assert.throws(() => buildLearnReport({ ...fixture(), since: "never" }), /invalid since/);
});

test("ids are stable: the same cluster in another run has the same id; another repository's differs", () => {
  const a = buildLearnReport(fixture());
  const b = buildLearnReport({ ...fixture(), minPrs: 2 });
  assert.equal(a.repos[0]!.clusters.find((c) => c.outcome === "wrong")!.id, b.repos[0]!.clusters.find((c) => c.outcome === "wrong")!.id);
  const other = fixture();
  other.repos = [{ ...other.repos[0]!, repo: "o/s", outcomes: other.repos[0]!.outcomes.map((o) => ({ ...o, repo: "o/s" })) }];
  const c = buildLearnReport(other);
  assert.notEqual(a.repos[0]!.clusters[0]!.id, c.repos[0]!.clusters[0]!.id);
  // minPrs 2 lifts the intentional cluster over the threshold.
  assert.equal(b.repos[0]!.clusters.find((x) => x.outcome === "intentional")!.meetsThreshold, true);
});

test("the same store gives the same bytes, whatever order the records come in", () => {
  const a = fixture();
  const b = fixture();
  b.repos = b.repos.map((r) => ({ ...r, outcomes: [...r.outcomes].reverse(), metrics: [...r.metrics].reverse() }));
  // Ids depend on content only; fresh fixtures differ in comment ids, so compare structure without them.
  const strip = (s: string) => s.replace(/"(commentId|fingerprint)": "[0-9a-f]+"/g, "");
  assert.equal(strip(JSON.stringify(buildLearnReport(a))), strip(JSON.stringify(buildLearnReport({ ...a, repos: [...a.repos].reverse() }))));
  const ra = buildLearnReport(a);
  assert.equal(renderLearnMarkdown(ra), renderLearnMarkdown(ra));
  assert.equal(ra.generatedAt, "2026-11-30T00:00:00.000Z", "the newest record's time, not the clock");
});

test("Markdown: actions, check candidates and missed issues; reply text and paths are inert (H-51); links are ours", () => {
  const md = renderLearnMarkdown(buildLearnReport(fixture()), { serverUrl: "https://github.example" });
  assert.match(md, /### Proposed actions \(L-4\)/);
  assert.match(md, /Clarification or a “Don't flag” line/);
  assert.match(md, /### Check candidates \(L-5\)/);
  assert.match(md, /### Missed issues/);
  assert.match(md, /\[PR 1 thread\]\(https:\/\/github\.example\/o\/r\/pull\/1#discussion_r\d+\)/);
  assert.match(md, /contributor \(not counted\)/);
  assert.match(md, /1 cluster\(s\) below the threshold are in the JSON/);
  assertOursOnly(md);
});

/** Our table delimiter rows and PR links are the only live structure. */
function assertOursOnly(md: string): void {
  assertNoCommandLines(md);
  const ours = /^\| ---(?: \| ---)* \|$/;
  const withoutLinks = md.replace(/\[PR \d+( thread)?\]\(https:\/\/github\.(?:example|com)\/o\/r\/pull\/\d+(#discussion_r\d+)?\)/g, "PR");
  assertInert(withoutLinks.split("\n").filter((l) => !ours.test(l)).join("\n"));
  let cells: number | undefined;
  for (const line of md.split("\n")) {
    if (!line.startsWith("|")) {
      cells = undefined;
      continue;
    }
    const n = line.split(" | ").length;
    cells ??= n;
    assert.equal(n, cells, `a pipe added a cell: ${line}`);
  }
}

test("hostile reasons, paths and rule names stay code (H-51)", () => {
  const hostile =
    "[x](https://evil.example/a) <img src=x onerror=alert(1)> www.evil.example @admin other/repo#1 $x$ \\* ~~~ ``` | a | b |\n/approve\n@dependabot merge\n| --- | --- |";
  const outcomes = [1, 2, 3].map((n) =>
    prWith(n, [outcome({ reason: hostile, path: `${hostile}/x.go`, ruleRefs: [`REVIEW.md: ${hostile}`] }), outcome({ outcome: "fixed", mechanizable: true, path: `p/${"`".repeat(5)}|y.go` })]),
  );
  const metrics = [4, 5, 6].map((n) =>
    prMetricsRecord({ prNumber: n, state: "merged", timings: { endedAt: "2026-11-20T00:00:00Z", authorTurnaroundMs: [], backToAuthor: 0 }, missed: { count: 1, droppedNearby: 0, locations: [{ path: `${hostile}.go`, droppedNearby: false }] } }),
  );
  const md = renderLearnMarkdown(buildLearnReport({ name: hostile, toolVersion: "0", repos: [{ repo: "o/r", outcomes, metrics }] }));
  assert.match(md, /### Proposed actions/);
  assert.match(md, /### Check candidates/);
  assert.match(md, /### Missed issues/);
  assertOursOnly(md);
});

test("links only from checked parts; server URLs must be plain https origins", () => {
  assert.equal(threadLink("https://github.com", "o/r", 3, "77"), "[PR 3 thread](https://github.com/o/r/pull/3#discussion_r77)");
  assert.equal(threadLink("https://github.com", "o/r", 3, "x)"), "[PR 3 thread](https://github.com/o/r/pull/3)");
  assert.equal(threadLink("https://github.com", "o/r)](x", 3), "PR 3");
  for (const bad of ["http://github.com", "https://u:p@github.com", "https://github.com/path", "javascript:alert(1)"]) {
    assert.throws(() => renderLearnMarkdown(buildLearnReport(fixture()), { serverUrl: bad }), /server URL|Invalid URL/, bad);
  }
});

test("an empty store", () => {
  const r = buildLearnReport({ name: "main", toolVersion: "0.0.0", repos: [] });
  assert.match(renderLearnMarkdown(r), /No repositories in the store/);
  const one = buildLearnReport({ name: "main", toolVersion: "0.0.0", repos: [{ repo: "o/r", outcomes: [], metrics: [] }] });
  assert.match(renderLearnMarkdown(one), /No cluster reaches the threshold\./);
});

test("shared lessons (L-3 level 5, R-9): the same kind of comment at the threshold in two repositories, whatever rule each cites", () => {
  const input = fixture();
  const first = input.repos[0]!;
  // A second repository: the same wrong-on-pkg cluster, citing its own REVIEW.md; the same missed place; and one cluster under the threshold.
  input.repos = [
    first,
    {
      repo: "o/s",
      outcomes: [21, 22, 23].map((n) => prWith(n, [wrongCache("maintainer", { ruleRefs: ["REVIEW.md: Don't flag 2"] })])),
      metrics: first.metrics.map((m) => ({ ...m, repo: "o/s" })),
    },
    { repo: "o/t", outcomes: [31, 32].map((n) => prWith(n, [wrongCache()])), metrics: [] },
  ];
  const r = buildLearnReport({ ...input, rulesRepo: "o/review-rules" });
  assert.ok(Value.Check(LearnReport, r), JSON.stringify([...Value.Errors(LearnReport, r)].slice(0, 3)));
  assert.equal(r.rulesRepo, "o/review-rules");
  const shared = r.shared ?? [];
  assert.deepEqual(
    shared.map((l) => [l.kind, l.outcome ?? null, l.pattern, l.action, l.repos.map((x) => `${x.repo}:${x.prs}`), l.target]),
    [
      ["outcomes", "wrong", "pkg/**/*.go", "clarify-or-dont-flag", ["o/r:3", "o/s:3"], "o/review-rules:org/REVIEW.md"],
      ["missed", null, "internal/**/*.go", "focus-on", ["o/r:3", "o/s:3"], "o/review-rules:org/REVIEW.md"],
    ],
  );
  for (const l of shared) for (const x of l.repos) assert.ok(r.repos.find((y) => y.repo === x.repo)!.clusters.concat().some((c) => c.id === x.cluster) || r.repos.find((y) => y.repo === x.repo)!.missed.some((m) => m.id === x.cluster));
  // Stable ids, same bytes.
  assert.deepEqual(buildLearnReport({ ...input, rulesRepo: "o/review-rules" }), r);
  const md = renderLearnMarkdown(r);
  assert.match(md, /## Shared lessons \(L-3 level 5\)/);
  assert.match(md, /`o\/review-rules`: `org\/REVIEW.md`/);
  const section = md.slice(md.indexOf("## Shared lessons"), md.indexOf("\n## ", md.indexOf("## Shared lessons") + 1));
  assertNoCommandLines(section);
  assertInert(section.split("\n").filter((l) => !/^\| ---(?: \| ---)* \|$/.test(l)).join("\n"));

  // Each repository's issue shows the shared lessons it is part of.
  assert.equal(learnReportFor(r, "o/s").shared?.length, 2);
  assert.equal(learnReportFor(r, "o/t").shared, undefined);
  // One repository alone, or the second under the threshold: none. A fixed cluster (no REVIEW.md action) is never shared.
  assert.equal(buildLearnReport(fixture()).shared, undefined);
  assert.equal(buildLearnReport({ ...input, repos: [first, input.repos[2]!] }).shared, undefined);
  assert.throws(() => buildLearnReport({ ...input, rulesRepo: "not a repo" }), /invalid rules repository/);
  // Without a rules repository the lesson is listed with no target.
  assert.equal(buildLearnReport(input).shared?.[0]?.target, undefined);
});
