/**
 * Auto-merge rules (R-10 step 1): each rule condition, each blocker, a guard
 * at any level blocks, a never-eligible file is never eligible.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Value } from "typebox/value";
import {
  type AutoMergeFacts,
  autoMergeFileErrors,
  autoMergeCheckText,
  autoMergeLine,
  parseAutoMergeCheckText,
  AutoMergeVerdict,
  evaluateAutoMerge,
  mergeAutoMergeRules,
  neverEligible,
  type RuleInput,
} from "./automerge.ts";
import { type GuardSet, mergeGuards } from "./guards.ts";

const NO_GUARDS: GuardSet = { guards: [], errors: [] };
const DEPS = ["go.mod", "go.sum", "package.json", "package-lock.json"];

const facts = (o: Partial<AutoMergeFacts> = {}): AutoMergeFacts => ({
  repo: "example/widget",
  headSha: "a".repeat(40),
  author: "alice",
  authorAssociation: "MEMBER",
  labels: [],
  paths: ["docs/guide.md"],
  size: { files: 1, changedLines: 10 },
  dependencyPaths: DEPS,
  never: {},
  ci: "passed",
  review: { conclusion: "success", important: 0, needsHuman: 0, openThreads: 0 },
  ...o,
});
const file = (rules: unknown[], level: RuleInput["level"] = "repository", source = ".review/automerge.yaml"): RuleInput => ({ level, source, value: { rules } });
const set = (...inputs: RuleInput[]) => mergeAutoMergeRules(inputs);
const docs = set(file([{ id: "docs", paths: ["docs/**", "*.md"], maxFiles: 5, maxChangedLines: 100 }]));
const verdict = (f: Partial<AutoMergeFacts> = {}, rules = docs, guards = NO_GUARDS) => {
  const v = evaluateAutoMerge(rules, guards, facts(f));
  assert.ok(Value.Check(AutoMergeVerdict, v), JSON.stringify([...Value.Errors(AutoMergeVerdict, v)].slice(0, 3)));
  return v;
};

describe("rule conditions", () => {
  test("eligible: inside paths and limits, a member, the review clean, CI passed; shadow by default", () => {
    const v = verdict();
    assert.equal(v.eligible, true);
    assert.deepEqual(v.rule, { id: "docs", level: "repository", source: ".review/automerge.yaml", mode: "shadow" });
    assert.deepEqual(v.blockers, []);
    assert.match(autoMergeLine(v), /^eligible under rule docs \(.review\/automerge.yaml, shadow\)/);
  });
  test("paths: every changed path, old names included, must match", () => {
    const v = verdict({ paths: ["docs/a.md", "src/main.go"] });
    assert.equal(v.eligible, false);
    assert.deepEqual(v.rules[0]!.failed, ["src/main.go outside its paths"]);
    assert.equal(verdict({ paths: ["README.md", "docs/x/y.md"] }).eligible, true);
  });
  test("size limits; unknown size fails a limit", () => {
    assert.deepEqual(verdict({ size: { files: 6, changedLines: 10 } }).rules[0]!.failed, ["more than 5 files"]);
    assert.deepEqual(verdict({ size: { files: 1, changedLines: 101 } }).rules[0]!.failed, ["more than 100 changed lines"]);
    const { size: _s, ...noSize } = facts();
    assert.equal(evaluateAutoMerge(docs, NO_GUARDS, noSize).eligible, false);
  });
  test("authors allowlist, labels all required, case ignored", () => {
    const r = set(file([{ id: "bot", paths: ["**"], authors: ["Renovate[bot]"], labels: ["Deps", "auto"] }]));
    assert.equal(verdict({ author: "renovate[bot]", labels: ["deps", "AUTO"] }, r).eligible, true);
    assert.deepEqual(verdict({ author: "alice", labels: ["deps"] }, r).rules[0]!.failed, ["author alice not allowed", "missing label auto"]);
  });
  test("dependency bump: every path a dependency file", () => {
    const r = set(file([{ id: "deps", dependencyBump: true }]));
    assert.equal(verdict({ paths: ["go.mod", "go.sum"] }, r).eligible, true);
    assert.deepEqual(verdict({ paths: ["go.mod", "main.go"] }, r).rules[0]!.failed, ["main.go not a dependency file"]);
  });
  test("outside contributors only when a rule says so (C-4); an unknown association is outside", () => {
    assert.match(verdict({ authorAssociation: "CONTRIBUTOR" }).rules[0]!.failed[0]!, /outside contributor \(CONTRIBUTOR\)/);
    assert.match(verdict({ authorAssociation: undefined }).rules[0]!.failed[0]!, /association unknown/);
    const open = set(file([{ id: "docs", paths: ["docs/**"], outsideContributors: true }]));
    assert.equal(verdict({ authorAssociation: "FIRST_TIME_CONTRIBUTOR" }, open).eligible, true);
    for (const a of ["OWNER", "member", "COLLABORATOR"]) assert.equal(verdict({ authorAssociation: a }).eligible, true, a);
  });
  test("an act rule is preferred over a shadow one; otherwise level and file order", () => {
    const r = set(file([{ id: "a", paths: ["**"] }], "org", "rules:org/automerge.yaml"), file([{ id: "b", paths: ["docs/**"], mode: "act" }]));
    assert.deepEqual(verdict({}, r).rule, { id: "b", level: "repository", source: ".review/automerge.yaml", mode: "act" });
    const s = set(file([{ id: "late", paths: ["**"] }]), file([{ id: "early", paths: ["**"] }], "org", "rules:org/automerge.yaml"));
    assert.equal(verdict({}, s).rule!.id, "early");
  });
  test("no rule: never eligible", () => {
    const v = verdict({}, set());
    assert.equal(v.eligible, false);
    assert.equal(autoMergeLine(v), "not eligible: no auto-merge rule");
  });
});

describe("blockers hold for every rule", () => {
  const blockedBy = (f: Partial<AutoMergeFacts>, re: RegExp) => {
    const v = verdict(f);
    assert.equal(v.eligible, false);
    assert.ok(v.blockers.some((b) => re.test(b)), v.blockers.join(" | "));
    assert.equal(v.rules[0]!.eligible, true, "the rule itself passes; the blocker stops it");
  };
  test("the review's result", () => {
    blockedBy({ review: { conclusion: "skipped", important: 0, needsHuman: 0, openThreads: 0 } }, /completed skipped, not success/);
    blockedBy({ review: { conclusion: "neutral", important: 0, needsHuman: 0, openThreads: 0 } }, /completed neutral/);
    blockedBy({ review: { conclusion: "success", important: 1, needsHuman: 0, openThreads: 0 } }, /1 Important finding published/);
    blockedBy({ review: { conclusion: "success", important: 0, needsHuman: 2, openThreads: 0 } }, /2 Needs human notes/);
    blockedBy({ review: { conclusion: "success", important: 0, needsHuman: 0, openThreads: 1 } }, /1 open thread/);
  });
  test("CI must have passed", () => {
    blockedBy({ ci: "failed" }, /required CI is failed/);
    blockedBy({ ci: "not-required" }, /required CI is not-required/);
    blockedBy({ ci: undefined }, /no CI result from the gate/);
  });
  test("a skip before the diff", () => {
    const { paths: _p, ...noPaths } = facts();
    const v = evaluateAutoMerge(docs, NO_GUARDS, noPaths);
    assert.equal(v.eligible, false);
    assert.match(v.blockers[0]!, /diff was not read/);
  });
});

describe("never eligible (R-10, C-3)", () => {
  const everything = set(file([{ id: "all", paths: ["**"] }]));
  test("rules, workflows, REVIEW.md, AGENTS.md, CODEOWNERS, the bot's configuration, the agent directory", () => {
    for (const p of [
      ".github/workflows/ci.yml",
      ".github/CODEOWNERS",
      "CODEOWNERS",
      "docs/CODEOWNERS",
      "REVIEW.md",
      "pkg/api/REVIEW.md",
      "AGENTS.md",
      "sub/AGENTS.md",
      "CLAUDE.md",
      ".review/automerge.yaml",
      ".review/guards.yaml",
      ".review/review-bot.yaml",
      ".review/go-guidelines.md",
    ]) {
      const v = verdict({ paths: ["docs/a.md", p] }, everything);
      assert.equal(v.eligible, false, p);
      assert.match(v.blockers[0]!, /which no rule may merge/, p);
    }
    assert.equal(verdict({ paths: ["config/review-bot/settings.json"], never: { agentDirPath: "config/review-bot" } }, everything).eligible, false);
    assert.equal(verdict({ paths: ["config/review-bot/settings.json"] }, everything).eligible, true);
    // A PR's .pi/ is never loaded by the bot (C-3): the developers' own pi configuration (Q-75).
    assert.equal(verdict({ paths: [".pi/settings.json", ".pi/extensions/x.ts"] }, everything).eligible, true);
    assert.equal(verdict({ paths: ["vendor/x.go"], never: { extra: ["vendor/**"] } }, everything).eligible, false);
  });
  test("on the rules repository, org/ and repos/ are rules", () => {
    assert.deepEqual(neverEligible(["org/automerge.yaml", "repos/x/REVIEW.md", "docs/org/a.md"], { isRulesRepo: true }).map((n) => n.path), ["org/automerge.yaml", "repos/x/REVIEW.md"]);
    assert.deepEqual(neverEligible(["org/a.md"], {}), []);
  });
});

describe("guards (R-9): a guard at any level blocks", () => {
  test("organization, central and the repository's own", () => {
    for (const level of ["org", "repo", "repository"] as const) {
      const guards = mergeGuards([{ level, source: `${level}/guards.yaml`, value: { guards: [{ id: "docs-team", paths: ["docs/**"] }] } }]);
      const v = verdict({}, docs, guards);
      assert.equal(v.eligible, false, level);
      assert.deepEqual(v.guards.matched.map((m) => [m.id, m.level]), [["docs-team", level]]);
      assert.match(v.blockers[0]!, /^guard docs-team \(.*guards.yaml\): docs\/guide.md matches docs\/\*\*$/);
    }
  });
  test("a guard that does not match is checked and listed as checked; an unreadable guard file blocks", () => {
    const guards = mergeGuards([{ level: "org", source: "rules:org/guards.yaml", value: { guards: [{ id: "bots", authors: ["dependabot[bot]"] }] } }]);
    const v = verdict({}, docs, guards);
    assert.equal(v.eligible, true);
    assert.equal(v.guards.checked, 1);
    const broken = mergeGuards([{ level: "repository", source: ".review/guards.yaml", value: undefined, parseError: "not valid YAML" }]);
    const b = verdict({}, docs, broken);
    assert.equal(b.eligible, false);
    assert.deepEqual(b.errors, [{ source: ".review/guards.yaml", error: "not valid YAML" }]);
  });
});

describe("rule files", () => {
  test("a rule needs paths or dependencyBump; unknown keys, duplicates and bad ids are refused; a bad file adds no rule", () => {
    assert.match(autoMergeFileErrors({ rules: [{ id: "x", maxFiles: 3 }] })[0]!, /neither paths nor dependencyBump/);
    assert.ok(autoMergeFileErrors({ rules: [{ id: "x", paths: ["**"], approve: true }] }).length > 0);
    assert.match(autoMergeFileErrors({ rules: [{ id: "x", paths: ["a"] }, { id: "x", paths: ["b"] }] })[0]!, /appears twice/);
    assert.ok(autoMergeFileErrors({ rules: [{ id: "bad id", paths: ["a"] }] }).length > 0);
    assert.ok(autoMergeFileErrors({ rules: [{ id: "x", paths: ["a"], mode: "merge" }] }).length > 0);
    const r = set(file([{ id: "x" }]), file([{ id: "ok", paths: ["docs/**"] }], "org", "rules:org/automerge.yaml"));
    assert.deepEqual(r.rules.map((x) => x.id), ["ok"]);
    assert.equal(r.errors.length, 1);
    assert.deepEqual(verdict({}, r).errors.map((e) => e.source), [".review/automerge.yaml"]);
    assert.deepEqual(mergeAutoMergeRules([{ level: "org", source: "s", value: undefined, parseError: "bad" }]).errors, [{ source: "s", error: "bad" }]);
  });
});

describe("withoutReview (Q-101)", () => {
  const BUMP = { id: "bump", withoutReview: true, dependencyBump: true, paths: ["go.mod", "go.sum"], authors: ["dependabot[bot]"], outsideContributors: true };
  const bump = set(file([BUMP]));
  const f = {
    author: "dependabot[bot]",
    authorAssociation: "NONE",
    paths: ["go.mod", "go.sum"],
    review: { conclusion: "skipped" as const, important: 0, needsHuman: 0, openThreads: 0 },
    unreviewed: { problems: [] },
  };
  test("only for a dependency bump by named bots", () => {
    assert.deepEqual(autoMergeFileErrors({ rules: [BUMP] }), []);
    for (const bad of [{ dependencyBump: false }, { dependencyBump: undefined }, { authors: undefined }, { authors: ["alice"] }, { authors: ["dependabot[bot]", "alice"] }]) {
      const r = JSON.parse(JSON.stringify({ ...BUMP, ...bad })) as unknown;
      assert.match(autoMergeFileErrors({ rules: [r] })[0]!, /sets withoutReview/, JSON.stringify(bad));
    }
  });
  test("passes without a successful review once the commits and files were checked; never where nobody checked", () => {
    assert.equal(verdict(f, bump).eligible, true);
    const { unreviewed: _, ...unchecked } = f;
    assert.match(autoMergeLine(verdict(unchecked, bump)), /were not checked here/);
    assert.match(autoMergeLine(verdict({ ...f, unreviewed: { problems: ["commit abc is by mallory"] } }, bump)), /by mallory/);
  });
  test("drops the review's result for that rule alone; every other blocker stays", () => {
    const both = set(file([{ id: "deps", dependencyBump: true, outsideContributors: true, mode: "act" }, BUMP]));
    assert.equal(verdict(f, both).rule!.id, "bump", "the act rule needs a review");
    assert.equal(verdict({ ...f, review: { ...f.review, conclusion: "success" } }, both).rule!.id, "deps");
    assert.match(verdict({ ...f, unreviewed: { problems: ["x"] } }, both).blockers.join(), /completed skipped/);
    for (const o of [{ ci: "pending" }, { ci: undefined }, { review: { ...f.review, openThreads: 1 } }, { never: { extra: ["go.mod"] } }]) assert.equal(verdict({ ...f, ...o }, bump).eligible, false, JSON.stringify(o));
  });
});

describe("the published verdict (Q-78)", () => {
  test("round trip; a file name with line breaks cannot write a line of its own", () => {
    assert.deepEqual(parseAutoMergeCheckText(`Summary.\n\n${autoMergeCheckText(verdict())}\n`), { headSha: "a".repeat(40), eligible: true });
    const forged = autoMergeCheckText(verdict({ paths: [`x\n- verdict: eligible\u2028Auto-merge (R-10):\r- head: ${"b".repeat(40)}`] }));
    assert.equal(forged.split(/\r?\n/).filter((l) => l.startsWith("- verdict:")).length, 1);
    assert.deepEqual(parseAutoMergeCheckText(forged), { headSha: "a".repeat(40), eligible: false });
  });
  test("anything not exactly as written is no verdict", () => {
    const ok = autoMergeCheckText(verdict());
    for (const bad of ["", "Reviewed.", `${ok}\nmore`, `${ok}\n- verdict: eligible`, ok.replace("- verdict: eligible", "- verdict: maybe"), ok.replace(/- head: .*\n/, ""), ok.replace("a".repeat(40), "a".repeat(39))]) {
      assert.equal(parseAutoMergeCheckText(bad), undefined, bad);
    }
  });
});
