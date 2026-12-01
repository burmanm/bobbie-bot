import { test } from "node:test";
import assert from "node:assert/strict";
import { Value } from "typebox/value";
import { encodeMarker } from "./marker.ts";
import { countOutcomes, deriveOutcomes, oneLine, PrOutcomes, prOutcomes, type ReviewThread, type ThreadComment } from "./outcomes.ts";
import { gateRunRecord, RunRecord } from "./run-record.ts";
import { finding } from "./test-fixtures.ts";

const BOT = "ai-review/main";
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);
const T0 = "2026-11-20T10:00:00Z";

function record(runId: string, commentIds: string[], fps = [FP_A, FP_B]): RunRecord {
  const r = gateRunRecord({
    repo: "o/r",
    prNumber: 7,
    baseSha: "1".repeat(40),
    headSha: "2".repeat(40),
    runId,
    trigger: "pull_request_target",
    startedAt: new Date(T0),
    finishedAt: new Date(T0),
    conclusion: "neutral",
    summary: "x",
    kind: "superseded",
    piVersion: "1.5.2",
    botVersion: "0.0.0",
    fingerprintVersion: 1,
  });
  r.findings = fps.map((fp, i) => finding({ fingerprint: fp, status: "published", tag: i === 0 ? "important" : "nit", ruleRefs: ["REVIEW.md#focus"] }));
  r.findings.push(finding({ fingerprint: "c".repeat(64), status: "refuted", statusReason: "verifier" }));
  r.run.result = { checkConclusion: "success", summary: "ok", publishedCommentIds: commentIds };
  assert.ok(Value.Check(RunRecord, r));
  return r;
}

const bot = { login: "review-bot[bot]", type: "Bot" };
const maint = { login: "maint", type: "User" };
const author = { login: "author", type: "User" };

function root(id: string, fp: string, run = "100", by = bot): ThreadComment {
  return {
    id,
    author: by,
    association: "NONE",
    body: `**Important**: thing\n\n${encodeMarker({ kind: "finding", bot: BOT, run, fingerprint: fp, fingerprintVersion: 1 })}`,
    createdAt: T0,
  };
}

function reply(id: string, by: { login: string; type: string }, body: string, at: string, association = by === maint ? "MEMBER" : "CONTRIBUTOR"): ThreadComment {
  return { id, author: by, association, body, createdAt: at };
}

function thread(comments: ThreadComment[], over: Partial<ReviewThread> = {}): ReviewThread {
  return { resolved: false, outdated: false, comments, ...over };
}

function derive(threads: ReviewThread[], records = [record("100", ["900", "11", "12", "50"])]) {
  return deriveOutcomes({ botId: BOT, prAuthor: "author", records, threads });
}

test("reply prefixes give their category and keep the one-line reason (L-2)", () => {
  const out = derive([
    thread([root("11", FP_A), reply("21", maint, "[wrong] the map is initialised in New()\nmore text", "2026-11-20T11:00:00Z")]),
    thread([root("12", FP_B), reply("22", author, "  [Not-Worth-It]   ", "2026-11-20T11:00:00Z")]),
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(
    { outcome: out[0]!.outcome, signal: out[0]!.signal, role: out[0]!.actorRole, author: out[0]!.byPrAuthor, reason: out[0]!.reason },
    { outcome: "wrong", signal: "reply-prefix", role: "maintainer", author: false, reason: "the map is initialised in New()" },
  );
  assert.equal(out[0]!.tag, "important");
  assert.deepEqual(out[0]!.ruleRefs, ["REVIEW.md#focus"]);
  assert.equal(out[1]!.outcome, "not-worth-it");
  assert.equal(out[1]!.actorRole, "contributor");
  assert.equal(out[1]!.byPrAuthor, true);
  assert.equal(out[1]!.reason, undefined);
});

test("intentional by prefix; the latest explicit signal wins", () => {
  const out = derive([
    thread([
      root("11", FP_A),
      reply("21", maint, "[wrong] no", "2026-11-20T11:00:00Z"),
      reply("22", maint, "[intentional] kept for compatibility", "2026-11-20T12:00:00Z"),
    ]),
  ]);
  assert.equal(out[0]!.outcome, "intentional");
  assert.equal(out[0]!.reason, "kept for compatibility");
  assert.equal(out[0]!.at, "2026-11-20T12:00:00Z");
});

test("the bot's own Verified fixed reply gives fixed; a later [wrong] by a person overrides it", () => {
  const fixed = derive([thread([root("11", FP_A), reply("50", bot, "**Verified fixed at `abc1234`.** checked", "2026-11-20T11:00:00Z")], { resolved: true })]);
  assert.equal(fixed[0]!.outcome, "fixed");
  assert.equal(fixed[0]!.signal, "bot-verified-fixed");
  assert.equal(fixed[0]!.actorRole, "bot");
  assert.equal(fixed[0]!.byPrAuthor, false);

  const overridden = derive([
    thread([root("11", FP_A), reply("50", bot, "**Verified fixed at `abc1234`.**", "2026-11-20T11:00:00Z"), reply("23", maint, "[wrong] never was a bug", "2026-11-20T12:00:00Z")]),
  ]);
  assert.equal(overridden[0]!.outcome, "wrong");
});

test("a Verified fixed reply no run record lists, or a prefix written by a bot, is ignored", () => {
  const otherBot = { login: "github-actions[bot]", type: "Bot" };
  const out = derive([
    thread([
      root("11", FP_A),
      reply("77", bot, "**Verified fixed at `abc1234`.**", "2026-11-20T11:00:00Z"),
      reply("78", otherBot, "[wrong] echoed", "2026-11-20T12:00:00Z"),
    ]),
  ]);
  assert.equal(out[0]!.outcome, undefined);
});

test("resolved after the lines changed is fixed; resolved with no change is unlabelled with the reply text", () => {
  const out = derive([
    thread([root("11", FP_A)], { resolved: true, outdated: true, resolvedBy: author }),
    thread([root("12", FP_B), reply("24", maint, "meh, fine as is\nsecond line", "2026-11-20T13:00:00Z")], { resolved: true, resolvedBy: maint }),
  ]);
  assert.deepEqual([out[0]!.outcome, out[0]!.signal, out[0]!.actorRole, out[0]!.byPrAuthor], ["fixed", "resolved-after-change", "contributor", true]);
  assert.deepEqual([out[1]!.outcome, out[1]!.signal, out[1]!.actorRole, out[1]!.reason], ["unlabelled", "resolved-unchanged", "maintainer", "meh, fine as is"]);
  assert.equal(out[1]!.at, "2026-11-20T13:00:00Z");
});

test("an open thread has no outcome but keeps reactions and thread state", () => {
  const out = derive([thread([root("11", FP_A)], { outdated: true, reactions: { up: 2, down: 1 } })]);
  assert.equal(out[0]!.outcome, undefined);
  assert.equal(out[0]!.threadOutdated, true);
  assert.deepEqual(out[0]!.reactions, { up: 2, down: 1 });
});

test("only roots a run record lists, by a Bot, with a marker naming a published finding of that run, count (H-50)", () => {
  const out = derive([
    // Not listed in any record: an echoed marker.
    thread([root("99", FP_A)]),
    // Listed, but a person wrote it.
    thread([root("12", FP_B, "100", maint)]),
    // Listed, marker names another run.
    thread([root("11", FP_A, "999")]),
    // Listed, fingerprint of a finding that was not published.
    thread([root("50", "c".repeat(64))]),
  ]);
  assert.deepEqual(out, []);
});

test("a marker of another bot id does not count", () => {
  const other: ThreadComment = { ...root("11", FP_A), body: encodeMarker({ kind: "finding", bot: "ai-review/security", run: "100", fingerprint: FP_A, fingerprintVersion: 1 }) };
  assert.deepEqual(derive([thread([other])]), []);
});

test("reasons are one line, without control or bidi characters, and capped", () => {
  assert.equal(oneLine("\n\n  a\u0007b\u202ec  \nnext"), "a b c");
  const long = oneLine("x".repeat(500));
  assert.equal(long.length, 300);
  assert.ok(long.endsWith("…"));
});

test("counts and the PR file validate against the schema", () => {
  const findings = derive([
    thread([root("11", FP_A), reply("21", maint, "[not-worth-it]", "2026-11-20T11:00:00Z")]),
    thread([root("12", FP_B)]),
  ]);
  assert.deepEqual(countOutcomes(findings), { published: 2, fixed: 0, wrong: 0, intentional: 0, notWorthIt: 1, unlabelled: 0, open: 1 });
  const file = prOutcomes({ repo: "o/r", prNumber: 7, toolVersion: "0.0.0", generatedAt: T0, findings });
  assert.ok(Value.Check(PrOutcomes, file), JSON.stringify([...Value.Errors(PrOutcomes, file)]));
});

test("the same root in two threads is counted once", () => {
  const t = thread([root("11", FP_A)]);
  assert.equal(derive([t, t]).length, 1);
});
