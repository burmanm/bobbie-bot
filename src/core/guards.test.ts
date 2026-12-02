/**
 * Guards (R-9 for R-10): a guard at any level holds, a repository cannot
 * lift an organization guard, and an unreadable file fails closed.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type GuardInput, type GuardSubject, guardFileErrors, matchGuards, mergeGuards } from "./guards.ts";

const pr = (o: Partial<GuardSubject> = {}): GuardSubject => ({ repo: "example/widget", author: "alice", paths: ["pkg/store/store.go"], ...o });
const org = (value: unknown): GuardInput => ({ level: "org", source: "rules:org/guards.yaml", value });
const central = (value: unknown): GuardInput => ({ level: "repo", source: "rules:repos/widget/guards.yaml", value });
const own = (value: unknown): GuardInput => ({ level: "repository", source: ".review/guards.yaml", value });
const ids = (set: ReturnType<typeof mergeGuards>, p: GuardSubject) => matchGuards(set, p).map((m) => `${m.guard.level}:${m.guard.id}`);

describe("conditions", () => {
  const set = mergeGuards([
    org({
      guards: [
        { id: "infra", paths: ["deploy/**", "*.tf"] },
        { id: "bots", authors: ["Renovate[bot]"] },
        { id: "bot-gomod", authors: ["renovate[bot]"], paths: ["go.mod"] },
        { id: "payments", repos: ["payments", "example/ledger"] },
        { id: "everything" },
      ],
    }),
  ]);
  test("paths: any changed path against any glob, REVIEW.md's dialect", () => {
    assert.deepEqual(ids(set, pr({ paths: ["deploy/prod/x.yaml"] })), ["org:infra", "org:everything"]);
    assert.deepEqual(ids(set, pr({ paths: ["modules/net/main.tf"] })), ["org:infra", "org:everything"]);
    const m = matchGuards(set, pr({ paths: ["a.go", "deploy/k.yaml"] }))[0]!;
    assert.deepEqual(m.why, ["deploy/k.yaml matches deploy/**"]);
  });
  test("authors: case ignored; every set condition must match", () => {
    assert.deepEqual(ids(set, pr({ author: "renovate[bot]" })), ["org:bots", "org:everything"]);
    assert.deepEqual(ids(set, pr({ author: "renovate[bot]", paths: ["go.mod"] })), ["org:bots", "org:bot-gomod", "org:everything"]);
    assert.deepEqual(ids(set, pr({ author: "alice", paths: ["go.mod"] })), ["org:everything"]);
  });
  test("repos: name or owner/name", () => {
    assert.deepEqual(ids(set, pr({ repo: "example/Payments" })), ["org:payments", "org:everything"]);
    assert.deepEqual(ids(set, pr({ repo: "example/ledger" })), ["org:payments", "org:everything"]);
    assert.deepEqual(ids(set, pr({ repo: "other/payments" })), ["org:payments", "org:everything"], "a name without owner matches in any owner: one rules repository per organization");
    assert.deepEqual(ids(set, pr({ repo: "other/ledger" })), ["org:everything"], "owner/name matches that repository only");
  });
  test("a guard with no condition matches every PR", () => {
    assert.deepEqual(matchGuards(set, pr()).at(-1)!.why, ["no condition: every PR"]);
  });
});

describe("a guard at any level holds (R-9)", () => {
  const orgGuard = org({ guards: [{ id: "infra", paths: ["deploy/**"] }] });
  test("a repository's file cannot disable, lift or narrow an organization guard", () => {
    const attempts: unknown[] = [
      { guards: [{ id: "infra", enabled: false }] },
      { guards: [{ id: "infra", paths: ["nothing/**"] }] },
      { guards: [] },
      { guards: [{ id: "infra", lift: true }] },
      { lift: ["infra"], guards: [] },
      { guards: [{ id: "infra", paths: [] }] },
    ];
    for (const a of attempts) {
      for (const level of [central, own]) {
        const set = mergeGuards([orgGuard, level(a)]);
        assert.ok(ids(set, pr({ paths: ["deploy/x"] })).includes("org:infra"), JSON.stringify(a));
      }
    }
  });
  test("the same id at two levels is two guards, organization first whatever the input order", () => {
    const set = mergeGuards([own({ guards: [{ id: "infra", authors: ["bob"] }] }), orgGuard]);
    assert.deepEqual(
      set.guards.map((g) => `${g.level}:${g.id}`),
      ["org:infra", "repository:infra"],
    );
    assert.deepEqual(ids(set, pr({ paths: ["deploy/x"], author: "bob" })), ["org:infra", "repository:infra"]);
  });
  test("a repository can add guards of its own", () => {
    const set = mergeGuards([orgGuard, own({ guards: [{ id: "schema", paths: ["db/migrations/**"] }] })]);
    assert.deepEqual(ids(set, pr({ paths: ["db/migrations/1.sql"] })), ["repository:schema"]);
  });
});

describe("an unreadable guard file fails closed (Q-67)", () => {
  test("invalid YAML, an unknown key, a wrong type or a duplicate id: one guard matching every PR, and the error", () => {
    const cases: GuardInput[] = [
      { level: "repository", source: ".review/guards.yaml", value: undefined, parseError: "not valid YAML: bad indentation" },
      own({ guards: [{ id: "x", enabled: false }] }),
      own({ guards: "none" }),
      own({ guards: [{ id: "x" }, { id: "x" }] }),
      own(null),
      own({ guards: [{ id: "bad id with spaces" }] }),
      own({ guards: [{ id: "x", paths: ["a\u0000b"] }] }),
    ];
    for (const c of cases) {
      const set = mergeGuards([c]);
      assert.equal(set.errors.length, 1, JSON.stringify(c.value));
      const m = matchGuards(set, pr({ paths: [], author: "anyone", repo: "x/y" }));
      assert.equal(m.length, 1);
      assert.equal(m[0]!.guard.id, "unreadable-guard-file");
      assert.deepEqual(m[0]!.why, ["unreadable guard file"]);
    }
  });
  test("a valid file has no errors; an empty list is valid", () => {
    assert.deepEqual(guardFileErrors({ guards: [] }), []);
    assert.deepEqual(mergeGuards([own({ guards: [] })]), { guards: [], errors: [] });
  });
});
