/**
 * ACP usage post-processors (R-7 step 2, A-6, Q-21, Q-27). An ACP agent that
 * reports no usage over ACP leaves the step's cost at 0 with
 * `usageComplete: false`. A post-processor, named in the agent's definition
 * (`"usage": "bob"`), runs right after the step on the machine that ran it
 * and reads the agent's own records for that session. It fills only what
 * the agent did not report over ACP, and says where each figure came from.
 *
 * bob (Q-21): a SQLite store, `~/.bob/db/bob.db`. Table `tasks` has one row
 * per ACP session; its `env` JSON holds `workspace` (the session's working
 * directory, the step's `acp-workspace-*`) and `model.id`; its `costs` JSON
 * is `{cost, contextTokens}`. Table `messages` has each assistant
 * message's `data._meta.spend` `{cost, contextTokens}`, whose costs sum to
 * the task's. There is no input/output token split, and `contextTokens` is
 * the largest context the session reached, not a token count to add up.
 * bob bills in its own credits; by the owner's answer to Q-27 (2026-12-02)
 * its `cost` is taken as US dollars. It is still not the billed amount.
 *
 * Read with `node:sqlite`, read-only. Only numbers and a model id leave
 * this module; nothing of the rows' text does (A-6: the record can be
 * public).
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const ACP_USAGE_READERS = ["bob"] as const;
export type AcpUsageReader = (typeof ACP_USAGE_READERS)[number];

/** In the agent definition: `"usage": "bob"` or `{"from": "bob", "db": "/abs/path/bob.db"}`. */
export interface AcpUsageConfig {
  from: AcpUsageReader;
  /** The agent's database; default `<HOME>/.bob/db/bob.db`, HOME as the agent sees it. */
  db?: string;
}

/** How the post-processor's read went: a fixed value, never the agent's text. */
export const USAGE_READ_STATUSES = ["ok", "missing", "unreadable", "no-session"] as const;
export type UsageReadStatus = (typeof USAGE_READ_STATUSES)[number];

export interface AcpUsageReading {
  status: UsageReadStatus;
  /** The session's cost in `unit`; an estimate, not the billed amount. */
  cost?: number;
  /** The unit `cost` is in. */
  unit?: string;
  /** The largest context the session reached, in tokens. */
  contextTokens?: number;
  /** The model the agent says served the session. */
  model?: string;
}

/** A model id as the record may hold it: no free text (A-6, O-5). */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
/** Q-27: bob's cost is taken as US dollars. */
const BOB_COST_UNIT = "usd";

/** Parse the definition's `usage` value; undefined when absent, a message when invalid. */
export function parseAcpUsageConfig(v: unknown): AcpUsageConfig | undefined | string {
  if (v === undefined) return undefined;
  if (typeof v === "string") return (ACP_USAGE_READERS as readonly string[]).includes(v) ? { from: v as AcpUsageReader } : `unknown usage reader "${v}" (known: ${ACP_USAGE_READERS.join(", ")})`;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return `"usage" must be a reader name or {"from": ..., "db": ...}`;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== "from" && k !== "db")) return `"usage" takes only "from" and "db"`;
  if (typeof o.from !== "string" || !(ACP_USAGE_READERS as readonly string[]).includes(o.from)) return `unknown usage reader ${JSON.stringify(o.from)} (known: ${ACP_USAGE_READERS.join(", ")})`;
  if (o.db !== undefined && (typeof o.db !== "string" || !isAbsolute(o.db))) return `"usage.db" must be an absolute path`;
  return { from: o.from as AcpUsageReader, ...(o.db === undefined ? {} : { db: o.db as string }) };
}

export function defaultBobDb(env: Readonly<Record<string, string | undefined>>): string {
  return join(env.HOME ?? homedir(), ".bob", "db", "bob.db");
}

const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

function jsonObject(text: unknown): Record<string, unknown> | undefined {
  if (typeof text !== "string") return undefined;
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * bob's figures for the session whose working directory was `workspace`.
 * Every failure is a status, never an exception: a post-processor never
 * fails a step.
 */
export async function readBobUsage(db: string, workspace: string): Promise<AcpUsageReading> {
  if (!existsSync(db)) return { status: "missing" };
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch {
    return { status: "unreadable" };
  }
  let conn: InstanceType<typeof sqlite.DatabaseSync> | undefined;
  try {
    conn = new sqlite.DatabaseSync(db, { readOnly: true });
    const tasks = conn.prepare(`SELECT id, env, costs FROM tasks WHERE json_extract(env, '$.workspace') = ?`).all(workspace) as Array<{ id: unknown; env: unknown; costs: unknown }>;
    if (tasks.length === 0) return { status: "no-session" };
    let cost: number | undefined;
    let context: number | undefined;
    const models = new Set<string>();
    for (const t of tasks) {
      const costs = jsonObject(t.costs);
      let c = finite(costs?.cost);
      let ctx = finite(costs?.contextTokens);
      if (c === undefined || ctx === undefined) {
        // No task total yet: the messages' spends, whose costs sum to it.
        const rows = conn
          .prepare(`SELECT json_extract(data, '$._meta.spend.cost') AS cost, json_extract(data, '$._meta.spend.contextTokens') AS ctx FROM messages WHERE task_id = ?`)
          .all(t.id as string) as Array<{ cost: unknown; ctx: unknown }>;
        const costs2 = rows.map((r) => finite(r.cost)).filter((x): x is number => x !== undefined);
        const ctxs = rows.map((r) => finite(r.ctx)).filter((x): x is number => x !== undefined);
        if (c === undefined && costs2.length > 0) c = costs2.reduce((a, b) => a + b, 0);
        if (ctx === undefined && ctxs.length > 0) ctx = Math.max(...ctxs);
      }
      if (c !== undefined) cost = (cost ?? 0) + c;
      if (ctx !== undefined) context = Math.max(context ?? 0, ctx);
      const model = (jsonObject(t.env)?.model as Record<string, unknown> | undefined)?.id;
      if (typeof model === "string" && MODEL_ID.test(model)) models.add(model);
    }
    const reading: AcpUsageReading = { status: "ok" };
    if (cost !== undefined) {
      reading.cost = Math.round(cost * 1e9) / 1e9;
      reading.unit = BOB_COST_UNIT;
    }
    if (context !== undefined) reading.contextTokens = Math.round(context);
    if (models.size === 1) reading.model = [...models][0]!;
    return reading;
  } catch {
    return { status: "unreadable" };
  } finally {
    try {
      conn?.close();
    } catch {
      // Closing a database that did not open.
    }
  }
}

/** The configured post-processor's reading for a session. */
export function readAcpUsage(config: AcpUsageConfig, workspace: string, agentEnv: Readonly<Record<string, string | undefined>>): Promise<AcpUsageReading> {
  switch (config.from) {
    case "bob":
      return readBobUsage(config.db ?? defaultBobDb(agentEnv), workspace);
  }
}
