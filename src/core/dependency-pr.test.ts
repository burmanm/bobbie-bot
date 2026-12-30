/** What stands in for a review under a `withoutReview` rule (Q-101). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type CommitFact, commitProblems, dependencyFileProblems, goModOtherChanges } from "./dependency-pr.ts";

const BOT = "dependabot[bot]";
const good: CommitFact = { sha: "a".repeat(40), author: BOT, committer: "web-flow", verified: true };
const other = "b".repeat(40);

test("commits: all by the PR's author, committed by GitHub or that author, signed, all read, up to the head", () => {
  assert.deepEqual(commitProblems(BOT, good.sha, [good], 1), []);
  assert.deepEqual(commitProblems(BOT, good.sha, [{ ...good, sha: other }, { ...good, committer: BOT }], 2), []);
  const bad: Array<[CommitFact[], number, RegExp]> = [
    [[], 0, /could not be read/],
    [[good], 251, /only 1 of 251/],
    [[{ ...good, sha: other }], 1, /do not include the PR's head/],
    [[good, { ...good, sha: other, author: "mallory", committer: "mallory" }], 2, /commit bbbbbbb is by mallory/],
    [[{ ...good, author: undefined }], 1, /unknown author/],
    // The author field is whatever the commit's maker typed; the signature and the committer are not.
    [[{ ...good, verified: false }], 1, /no signature GitHub verified/],
    [[{ ...good, committer: "mallory" }], 1, /committed by mallory/],
  ];
  for (const [commits, total, re] of bad) assert.match(commitProblems(BOT, good.sha, commits, total).join("; "), re);
});

const MOD = `module example.com/op

go 1.24.0

require (
	k8s.io/api v0.33.0 // comment
	k8s.io/client-go v0.33.0
)

replace example.com/x => example.com/y v1.0.0
`;

test("go.mod: versions may change, an existing replace may stay; nothing else may change", () => {
  const bump = MOD.replace("api v0.33.0", "api v0.34.0").replace("go 1.24.0", "go 1.24.1\n\ntoolchain go1.24.3") + "require golang.org/x/net v0.40.0 // indirect\n";
  assert.deepEqual(goModOtherChanges(MOD, bump), []);
  assert.deepEqual(goModOtherChanges(MOD, MOD.replace("replace example.com/x => example.com/y v1.0.0", "replace (\n\texample.com/x  =>  example.com/y v1.0.0\n)")), [], "the block form says the same");
  const bad: Array<[string, string[]]> = [
    [MOD + "replace k8s.io/api => github.com/mallory/api v0.33.0\n", ["replace"]],
    [MOD + "replace (\n\tk8s.io/api => ../api\n)\n", ["replace"]],
    [MOD.replace("y v1.0.0", "y v1.0.1"), ["replace"]],
    [MOD.replace(/replace.*\n/, ""), ["replace"]],
    [MOD.replace("example.com/op", "example.com/other"), ["module"]],
    [MOD + "exclude k8s.io/api v0.32.0\n", ["exclude"]],
    [MOD + "tool golang.org/x/tools/cmd/stringer\n", ["tool"]],
    [MOD + "godebug default=go1.21\n", ["godebug"]],
    [MOD + "::error::x y\n", ["an unknown directive"]],
    [MOD.replace("k8s.io/api v0.33.0", "k8s.io/api v0.33.0 => evil.example v1"), ["require"]],
  ];
  for (const [after, verbs] of bad) assert.deepEqual(goModOtherChanges(MOD, after), verbs, after);
});

test("files: only modified go.mod and go.sum can be checked", () => {
  assert.deepEqual(dependencyFileProblems([{ path: "go.mod", status: "modified", before: MOD, after: MOD }, { path: "sub/go.sum", status: "modified" }]), []);
  assert.match(dependencyFileProblems([{ path: "package.json", status: "modified" }]).join(), /package\.json cannot be checked without a review/);
  assert.match(dependencyFileProblems([{ path: "go.sum", status: "added" }]).join(), /go\.sum is added, not modified/);
  assert.match(dependencyFileProblems([{ path: "go.mod", status: "modified", after: MOD }]).join(), /could not be read/);
  assert.match(dependencyFileProblems([{ path: "go.mod", status: "modified", before: MOD, after: `${MOD}exclude a v1.0.0\n` }]).join(), /changes exclude/);
});
