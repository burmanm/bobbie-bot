/** ACP agents from settings.json (R-7 step 4, F-7). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, parseAgentSettings } from "./agent-settings.ts";
import { acpAgentsFromSettings } from "./acp-agents.ts";

const settings = (acpAgents: unknown) => parseAgentSettings(JSON.stringify({ reviewBot: { acpAgents } }));

test("agents resolve: env from references, a relative command in the agent directory, a bare one on PATH, usage parsed", () => {
  const s = settings({
    bob: { command: "node_modules/.bin/bob", args: ["acp", "--accept-license"], env: { BOB_KEY: "$REVIEW_BOB_KEY" }, usage: "bob" },
    claude: { command: "claude-code-acp", model: "sonnet" },
    abs: { command: "/usr/local/bin/x" },
  });
  assert.deepEqual(acpAgentsFromSettings(s, "/agent", { REVIEW_BOB_KEY: "k" }), {
    bob: { command: "/agent/node_modules/.bin/bob", args: ["acp", "--accept-license"], env: { BOB_KEY: "k" }, usage: { from: "bob" } },
    claude: { command: "claude-code-acp", model: "sonnet" },
    abs: { command: "/usr/local/bin/x" },
  });
});

test("no secret in settings.json: env values must be $NAME references, and a missing variable is an error, not an empty value", () => {
  assert.throws(() => settings({ bob: { command: "bob", env: { BOB_KEY: "sk-literal" } } }), ConfigError);
  assert.throws(() => acpAgentsFromSettings(settings({ bob: { command: "bob", env: { BOB_KEY: "$UNSET_VAR" } } }), "/agent", {}), /reviewBot\.acpAgents\.bob\.env\.BOB_KEY names \$UNSET_VAR, which is not set/);
});

test("refused: bad names, unknown fields, unknown usage readers", () => {
  assert.throws(() => settings({ "-x": { command: "x" } }), ConfigError);
  assert.throws(() => settings({ x: { command: "x", cwd: "/tmp" } }), ConfigError);
  assert.throws(() => acpAgentsFromSettings(settings({ x: { command: "x", usage: "claude" } }), "/agent", {}), /usage: unknown usage reader "claude"/);
});
