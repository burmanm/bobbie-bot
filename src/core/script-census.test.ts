/** The census of saved scripts (R-6 step 1; A-6, L-5): parsing tool calls, classes, links to findings, the report. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { buildLearnReport } from "./learn.ts";
import { buildLearnChecks, LearnChecks, renderLearnChecksMarkdown } from "./learn-checks.ts";
import { assertInert, assertNoCommandLines } from "./markdown-testing.ts";
import type { SavedScript } from "./saved-scripts.ts";
import { classifyScript, parseToolCalls, scriptCensus } from "./script-census.ts";
import { finding, findingOutcome, prOutcomesWith, runRecordWith } from "./test-fixtures.ts";

let seq = 0;
export function savedScript(source: string, tools: string[], over: Partial<SavedScript> = {}): SavedScript {
  seq++;
  return { id: `script-${seq}`, step: "reviewer", toolCallId: `c${seq}`, source, sourceTruncated: false, sourceRedacted: false, outcome: "ok", nestedCalls: tools.map((tool) => ({ tool, isError: false })), nestedTruncated: false, ...over };
}

const DETECTOR = `const hits = await tools.grep({ pattern: "s\\\\.items\\\\[[a-z]+\\\\] =", path: "pkg", glob: "*.go" });\nreturn hits;`;

test("tool calls: literal object arguments are read; anything built at run time is not", () => {
  assert.deepEqual(parseToolCalls(DETECTOR), [{ tool: "grep", args: { pattern: "s\\.items\\[[a-z]+\\] =", path: "pkg", glob: "*.go" } }]);
  assert.deepEqual(parseToolCalls(`await tools.read({ 'path': 'a.go', limit: 20, ignoreCase: true })`), [{ tool: "read", args: { path: "a.go", limit: 20, ignoreCase: true } }]);
  assert.deepEqual(parseToolCalls("for (const p of ps) await tools.grep({ pattern: p })"), [{ tool: "grep" }]);
  assert.deepEqual(parseToolCalls("await tools.grep({ pattern: `x${y}` })"), [{ tool: "grep" }]);
  assert.deepEqual(parseToolCalls("await tools.grep(opts)"), [{ tool: "grep" }]);
  assert.deepEqual(parseToolCalls("await tools.grep({ pattern: 'a' }).then(f)"), [{ tool: "grep", args: { pattern: "a" } }]);
  assert.deepEqual(parseToolCalls("return 6 * 7"), []);
});

test("classes: detector, one-off, other, not replayable", () => {
  assert.equal(classifyScript(savedScript(DETECTOR, ["grep"])).class, "detector");
  assert.deepEqual(classifyScript(savedScript(DETECTOR, ["grep"])).greps, [{ pattern: "s\\.items\\[[a-z]+\\] =", path: "pkg", glob: "*.go" }]);
  assert.equal(classifyScript(savedScript(`await tools.grep({ pattern: "TODO" })`, ["grep"])).class, "detector", "the whole tree");
  const cases: Array<[string, string[], Partial<SavedScript>, string, RegExp]> = [
    [`await tools.read({ path: "pkg/a.go" })`, ["read"], {}, "one-off", /calls read/],
    [`await tools.grep({ pattern: "x", path: "pkg/a.go" })`, ["grep"], {}, "one-off", /named files/],
    [`for (const p of ["a", "b"]) await tools.grep({ pattern: p, path: "pkg" })`, ["grep", "grep"], {}, "one-off", /run time/],
    [`await tools.ls({ path: "pkg" })`, ["ls"], {}, "one-off", /searches no pattern/],
    [`await tools.grep({ pattern: "x" }); await tools.read({ path: "a.go" })`, ["grep", "read"], {}, "one-off", /calls read/],
    // A nested call the source does not show (a module tool called through a helper) still counts.
    [DETECTOR, ["grep", "relay_tool"], {}, "one-off", /calls relay_tool/],
    ["return 6 * 7", [], {}, "other", /no tool/],
    [DETECTOR, ["grep"], { sourceTruncated: true }, "unreplayable", /cut/],
    [DETECTOR, ["grep"], { sourceRedacted: true }, "unreplayable", /redacted/],
    [DETECTOR, ["grep"], { outcome: "error" }, "unreplayable", /ended error/],
  ];
  for (const [src, tools, over, cls, reason] of cases) {
    const k = classifyScript(savedScript(src, tools, over));
    assert.equal(k.class, cls, src);
    assert.match(k.reason, reason, src);
  }
});

function storeData() {
  // Check candidate: fixed, mechanizable, 3 PRs; PRs 1 and 2 found by a detector script, PR 3 by a one-off.
  const runs = [1, 2, 3].map((n) => {
    const s = n < 3 ? savedScript(DETECTOR, ["grep"]) : savedScript(`await tools.read({ path: "pkg/c3.go" })`, ["read"]);
    const fp = String(n).repeat(64);
    const record = runRecordWith({ pr: n, runId: `run-${n}`, at: `2026-11-0${n}T00:00:00Z`, findings: [finding({ status: "published", fingerprint: fp, scriptId: s.id }), finding({ status: "refuted", fingerprint: "e".repeat(64), scriptId: s.id })] });
    return { record, scripts: { schemaVersion: 1 as const, scripts: [s, savedScript("return 1", [])], droppedScripts: n === 1 ? 2 : 0 } };
  });
  runs.push({ record: runRecordWith({ pr: 4, runId: "run-4", at: "2026-11-04T00:00:00Z" }), scripts: undefined as never });
  const outcomes = [1, 2, 3].map((n) => prOutcomesWith(n, [findingOutcome({ runId: `run-${n}`, fingerprint: String(n).repeat(64), outcome: "fixed", mechanizable: true, path: `pkg/c${n}.go` })]));
  return { runs, outcomes };
}

test("census: counts by class, the scripts that produced published findings, dropped scripts", () => {
  const { runs } = storeData();
  const c = scriptCensus(runs);
  assert.equal(c.runs, 4);
  assert.equal(c.runsWithScripts, 3);
  assert.equal(c.dropped, 2);
  assert.deepEqual(c.total, { detector: 2, "one-off": 1, other: 3, unreplayable: 0 });
  assert.deepEqual(c.producedFindings, { detector: 2, "one-off": 1, other: 0, unreplayable: 0 });
  assert.deepEqual(c.scripts[0]!.findings, ["1".repeat(64)], "a refuted finding is not one the script produced");
});

test("the checks report: each check candidate with its scripts; JSON valid, Markdown inert", () => {
  const { runs, outcomes } = storeData();
  const learn = buildLearnReport({ name: "main", toolVersion: "0", repos: [{ repo: "o/r", outcomes, metrics: [] }] });
  const r = buildLearnChecks(learn, new Map([["o/r", scriptCensus(runs)]]));
  assert.ok(Value.Check(LearnChecks, r), JSON.stringify([...Value.Errors(LearnChecks, r)].slice(0, 3)));
  const [cand] = r.repos[0]!.candidates;
  assert.deepEqual(cand!.prs, [1, 2, 3]);
  assert.deepEqual(cand!.byClass, { detector: 2, "one-off": 1, other: 0, unreplayable: 0 });
  const md = renderLearnChecksMarkdown(r);
  assert.match(md, /### Saved scripts \(A-6\)/);
  assert.match(md, /\| All \| 2 \| 1 \| 3 \| 0 \|/);
  assert.match(md, /detector \(`literal pattern searches over directories`\)/);
  assertNoCommandLines(md);
  const ours = /^\| ---(?: \| ---)* \|$/;
  assertInert(md.replace(/\[PR \d+( thread)?\]\(https:\/\/github\.com\/o\/r\/pull\/\d+(#discussion_r\d+)?\)/g, "PR").split("\n").filter((l) => !ours.test(l)).join("\n"));
  const none = buildLearnChecks(buildLearnReport({ name: "main", toolVersion: "0", repos: [{ repo: "o/r", outcomes: [], metrics: [] }] }), new Map());
  assert.match(renderLearnChecksMarkdown(none), /No check candidate/);
});
