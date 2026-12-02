/** ACP usage post-processors (R-7 step 2, Q-21, Q-27): bob's SQLite store, read-only; fixtures made here. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";
import { noteTool } from "../testing.ts";
import { createAcpAgentStep } from "./acp-step.ts";
import { defaultBobDb, parseAcpUsageConfig, readBobUsage } from "./usage.ts";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fake-agent.ts");
const work = realpathSync(mkdtempSync(join(tmpdir(), "acp-usage-")));
after(() => rmSync(work, { recursive: true, force: true }));

let seq = 0;
/** A database with bob's two tables (the columns the reader uses, and some it does not). */
function bobDb(): string {
  const path = join(work, `bob-${++seq}.db`);
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT, env TEXT, costs TEXT, created_at INTEGER);
           CREATE TABLE messages (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, role TEXT, data TEXT NOT NULL, created_at INTEGER);`);
  db.close();
  return path;
}

function addTask(path: string, id: string, env: unknown, costs: unknown, messages: unknown[] = []): void {
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO tasks (id, env, costs) VALUES (?, ?, ?)").run(id, JSON.stringify(env), costs === null ? null : JSON.stringify(costs));
  messages.forEach((m, i) => db.prepare("INSERT INTO messages (id, task_id, data) VALUES (?, ?, ?)").run(`${id}-m${i}`, id, JSON.stringify(m)));
  db.close();
}

describe("readBobUsage (Q-21)", () => {
  const WS = "/runs/run-1/snapshot/acp-workspace-AbC123";

  test("the session's task gives the cost in bob's unit, the largest context, and the model id", async () => {
    const db = bobDb();
    addTask(db, "other", { workspace: "/elsewhere", model: { id: "x" } }, { cost: 9, contextTokens: 9 });
    addTask(db, "t1", { workspace: WS, model: { id: "premium-ide", provider: "" } }, { cost: 0.289056, contextTokens: 17333 });
    assert.deepEqual(await readBobUsage(db, WS), { status: "ok", cost: 0.289056, unit: "usd", contextTokens: 17333, model: "premium-ide" });
  });

  test("without a task total, the messages' spends: costs summed, context the largest", async () => {
    const db = bobDb();
    addTask(db, "t1", { workspace: WS, model: { id: "premium-ide" } }, null, [
      { role: "user", content: "x" },
      { role: "assistant", content: "secret", _meta: { spend: { cost: 0.1, contextTokens: 1000 } } },
      { role: "assistant", content: "secret", _meta: { spend: { cost: 0.2, contextTokens: 3000 } } },
    ]);
    assert.deepEqual(await readBobUsage(db, WS), { status: "ok", cost: 0.3, unit: "usd", contextTokens: 3000, model: "premium-ide" });
  });

  test("missing, unreadable, no session, odd values: a status, never an exception, never text", async () => {
    assert.deepEqual(await readBobUsage(join(work, "none.db"), WS), { status: "missing" });
    const garbage = join(work, "garbage.db");
    writeFileSync(garbage, "not a database");
    assert.deepEqual(await readBobUsage(garbage, WS), { status: "unreadable" });
    const empty = bobDb();
    assert.deepEqual(await readBobUsage(empty, WS), { status: "no-session" });
    const odd = bobDb();
    addTask(odd, "t1", { workspace: WS, model: { id: "has spaces <b>" } }, { cost: -1, contextTokens: "many" });
    assert.deepEqual(await readBobUsage(odd, WS), { status: "ok" }, "a negative cost, a non-number and a model id with free text are left out");
  });

  test("the database is opened read-only: the reader writes nothing", async () => {
    const db = bobDb();
    addTask(db, "t1", { workspace: WS }, { cost: 1, contextTokens: 2 });
    const before = readFileSync(db);
    await readBobUsage(db, WS);
    assert.deepEqual(readFileSync(db), before);
  });

  test("the definition's usage value", () => {
    assert.deepEqual(parseAcpUsageConfig("bob"), { from: "bob" });
    assert.deepEqual(parseAcpUsageConfig({ from: "bob", db: "/x/bob.db" }), { from: "bob", db: "/x/bob.db" });
    assert.equal(parseAcpUsageConfig(undefined), undefined);
    for (const bad of ["claude", { from: "bob", db: "rel.db" }, { from: "bob", extra: 1 }, 7, ["bob"]]) assert.equal(typeof parseAcpUsageConfig(bad), "string", JSON.stringify(bad));
    assert.equal(defaultBobDb({ HOME: "/home/u" }), "/home/u/.bob/db/bob.db");
  });
});

describe("the ACP step runs the post-processor after the session (R-7 step 2)", () => {
  const request = (headDir: string) => ({
    role: "reviewer" as const,
    model: { provider: "acp", id: "bob" },
    systemPrompt: "Review.",
    prompt: "Go.",
    roots: { head: headDir },
    readTools: ["read" as const],
    outputTools: [noteTool],
    limits: { timeoutMs: 30_000, maxTurns: 10 },
  });

  test("bob reports nothing over ACP: its own records fill the model and its cost, taken as US dollars (Q-27), but not billed; usage incomplete without tokens; only numbers and ids", async () => {
    const headDir = join(mkdtempSync(join(work, "snap-")), "head");
    mkdirSync(headDir);
    const db = bobDb();
    const step = createAcpAgentStep({ agents: { bob: { command: process.execPath, args: [FAKE, "bob"], env: { FAKE_BOB_DB: db }, usage: { from: "bob", db } } } });
    const r = await step.run(request(headDir));
    assert.equal(r.outcome, "ok", r.error?.message);
    assert.deepEqual(r.outputs.map((o) => o.value.title), ["bob"]);
    assert.deepEqual(r.servedModels, ["premium-ide"]);
    assert.equal(r.usage.costUsd, 0.289056, "bob's cost counts as US dollars (Q-27)");
    assert.equal(r.usage.costIsBilled, false, "an estimate, not the billed amount");
    assert.equal(r.usage.usageComplete, false, "bob reports no token counts");
    assert.deepEqual(r.usage.sources, { tokens: "none", cost: "post-processor", model: "post-processor" });
    assert.deepEqual(r.usage.agent, { reader: "bob", status: "ok", billed: false, cost: 0.289056, unit: "usd", contextTokens: 17333 });
    assert.ok(!JSON.stringify(r.usage).includes("secret"), "no text from the agent's records");
  });

  test("without a record, or without a post-processor, the step is as before and says where nothing came from", async () => {
    const headDir = join(mkdtempSync(join(work, "snap-")), "head");
    mkdirSync(headDir);
    const missing = createAcpAgentStep({ agents: { bob: { command: process.execPath, args: [FAKE, "bob"], usage: { from: "bob", db: join(work, "absent.db") } } } });
    const r = await missing.run(request(headDir));
    assert.equal(r.outcome, "ok", r.error?.message);
    assert.equal(r.usage.usageComplete, false);
    assert.deepEqual(r.usage.agent, { reader: "bob", status: "missing", billed: false });
    assert.deepEqual(r.usage.sources, { tokens: "none", cost: "none", model: "none" });
    assert.deepEqual(r.servedModels, ["acp/bob"]);
    const plain = createAcpAgentStep({ agents: { bob: { command: process.execPath, args: [FAKE, "bob"] } } });
    const p = await plain.run(request(headDir));
    assert.equal(p.usage.agent, undefined);
    assert.deepEqual(p.usage.sources, { tokens: "none", cost: "none", model: "none" });
  });

  test("an agent that reports over ACP keeps its own figures: the post-processor replaces nothing", async () => {
    const headDir = join(mkdtempSync(join(work, "snap-")), "head");
    mkdirSync(headDir);
    const db = bobDb();
    const logFile = join(work, "acp-log.jsonl");
    const step = createAcpAgentStep({ agents: { fake: { command: process.execPath, args: [FAKE, "outputs"], env: { FAKE_ACP_LOG: logFile }, usage: { from: "bob", db } } } });
    const r = await step.run({ ...request(headDir), model: { provider: "acp", id: "fake" } });
    assert.equal(r.usage.costUsd, 0.02);
    assert.deepEqual(r.usage.sources, { tokens: "acp", cost: "acp", model: "acp" });
    assert.equal(r.usage.agent, undefined, "nothing was missing, so nothing was read");
    assert.deepEqual(r.servedModels, ["fake-model-1"]);
  });
});

test("a step record with sources and the post-processor's reading matches the run-record schema; free text there does not (A-6)", async () => {
  const { Value } = await import("typebox/value");
  const { StepRecord } = await import("../../core/run-record.ts");
  const step = {
    name: "review:all",
    role: "reviewer",
    configuredModel: "acp/bob",
    servedModels: ["premium-ide"],
    outcome: "ok",
    usage: {
      turns: 1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.29, costIsBilled: false, wallMs: 5,
      sources: { tokens: "none", cost: "post-processor", model: "post-processor" },
      agent: { reader: "bob", status: "ok", billed: false, cost: 0.29, unit: "usd", contextTokens: 17333 },
    },
    usageComplete: false,
    rejectedCalls: [],
  };
  assert.ok(Value.Check(StepRecord, step));
  assert.ok(!Value.Check(StepRecord, { ...step, usage: { ...step.usage, agent: { ...step.usage.agent, note: "log text" } } }));
  assert.ok(!Value.Check(StepRecord, { ...step, usage: { ...step.usage, agent: { ...step.usage.agent, billed: true } } }), "never billed");
});
