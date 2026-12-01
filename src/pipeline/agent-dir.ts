/**
 * The operator's agent directory (F-7) as the review and the eval load it:
 * `settings.json` read and checked, the listed packages verified as
 * installed, and what the pi SDK step then loads from it. Shared by
 * `review-bot review` (src/cli/review.ts) and `review-bot eval`
 * (src/eval/replay.ts) so both apply the same checks. Does not load pi.
 */
import type { CodemodeSettings } from "./agent-settings.ts";
import { type AgentSettings, ConfigError, readAgentSettings } from "./agent-settings.ts";

/**
 * Read `settings.json` and verify the packages it lists. pi skips a listed
 * package that is not installed (offline) and goes on without it; for the
 * bot that is a configuration error (F-7). This also refuses an AGENTS.md or
 * SYSTEM.md in the directory (C-3a): always for an explicit directory, and
 * for pi's own (the `/review-bot` command) when it lists packages. The read
 * roots do not exist yet: `forbiddenRoots` stands in for them, and the run
 * and every step check again. Throws a ConfigError.
 */
export async function loadAgentDir(agentDir: string, o: { explicit: boolean; forbiddenRoots: readonly string[] }): Promise<AgentSettings> {
  const settings = readAgentSettings(agentDir);
  if (o.explicit || settings.packages.length > 0) {
    const { SetupConfigError, verifyInstalled } = await import("../setup/index.ts");
    try {
      verifyInstalled({ agentDir, packages: settings.packages, forbiddenRoots: [...o.forbiddenRoots] });
    } catch (e) {
      if (e instanceof SetupConfigError) throw new ConfigError(e.message);
      throw e;
    }
  }
  return settings;
}

/** What the pi SDK step loads from the agent directory: exactly the listed packages, and pi's codemode settings (F-7). */
export function agentDirStepOptions(
  agentDir: string,
  settings: AgentSettings,
  explicit: boolean,
): { agentDir: string; packages?: AgentSettings["packages"]; codemode?: CodemodeSettings } {
  return {
    agentDir,
    ...(explicit || settings.packages.length > 0 ? { packages: settings.packages } : {}),
    ...(settings.codemode === undefined ? {} : { codemode: settings.codemode }),
  };
}
