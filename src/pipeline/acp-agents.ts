/**
 * ACP agents from the agent directory's settings.json (R-7 step 4, F-7):
 * `reviewBot.acpAgents`, resolved for one run. pi 1.5.2's provider API
 * cannot host an ACP agent (its stream handler gets no read roots and never
 * sees the agent's own tools, so the agent could not be confined, C-3a), so
 * the agents are configured in the bot's own settings key instead and still
 * run through the bot's ACP step.
 *
 * - `env` values are `$NAME` references to this process's environment; a
 *   missing variable is a configuration error, never an empty value.
 * - A `command` with a slash that is not absolute is relative to the agent
 *   directory, where the setup job installed it; a bare name is looked up
 *   on `PATH` as before.
 * - `--acp-config` and `--acp-agent` replace a settings agent of the same
 *   name (flags over settings, F-7).
 */
import { isAbsolute, resolve } from "node:path";
import type { AcpAgentConfig } from "../agent/index.ts";
import { parseAcpUsageConfig } from "../agent/acp/usage.ts";
import { type AgentSettings, ConfigError } from "./agent-settings.ts";

export function acpAgentsFromSettings(settings: AgentSettings, agentDir: string, env: Readonly<Record<string, string | undefined>>): Record<string, AcpAgentConfig> {
  const out: Record<string, AcpAgentConfig> = {};
  for (const [name, a] of Object.entries(settings.reviewBot.acpAgents ?? {})) {
    const at = `reviewBot.acpAgents.${name}`;
    const command = a.command.includes("/") && !isAbsolute(a.command) ? resolve(agentDir, a.command) : a.command;
    const resolved: Record<string, string> = {};
    for (const [k, ref] of Object.entries(a.env ?? {})) {
      const v = env[ref.slice(1)];
      if (v === undefined) throw new ConfigError(`${at}.env.${k} names ${ref}, which is not set`);
      resolved[k] = v;
    }
    const usage = parseAcpUsageConfig(a.usage);
    if (typeof usage === "string") throw new ConfigError(`${at}.usage: ${usage}`);
    out[name] = {
      command,
      ...(a.args === undefined ? {} : { args: [...a.args] }),
      ...(a.env === undefined ? {} : { env: resolved }),
      ...(a.model === undefined ? {} : { model: a.model }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  return out;
}
