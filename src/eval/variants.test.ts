/** Eval variants (E-4): what a variant may set, checked before anything runs; paths relative to the file. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseVariants, VariantsError } from "./variants.ts";

const parse = (variants: unknown[]) => parseVariants(JSON.stringify({ variants }), "/evals");
const fails = (variants: unknown[], message: RegExp) => assert.throws(() => parse(variants), (e: unknown) => e instanceof VariantsError && message.test(e.message));

test("a variant resolves its paths against the variants file and parses its values", () => {
  const [v] = parse([
    {
      name: "candidate",
      description: "REVIEW.md edit",
      models: { reviewer: "openrouter/vendor/model:high", verifier: "acp/bob" },
      thinking: { reviewer: "low" },
      providers: { reviewer: ["anthropic"] },
      agentDir: "agent",
      acpAgents: { bob: { command: "bob", args: ["--acp"] } },
      methodDir: "/abs/pi-review",
      knowledge: { "o/r": { dir: "knowledge/r", guidelines: ["g.md"] } },
      maxCostUsd: 2.5,
      runTimeout: "20m",
      unverified: "summary",
    },
  ]);
  assert.deepEqual(v, {
    name: "candidate",
    description: "REVIEW.md edit",
    models: { reviewer: "openrouter/vendor/model:high", verifier: "acp/bob" },
    thinking: { reviewer: "low" },
    providers: { reviewer: ["anthropic"] },
    agentDir: "/evals/agent",
    acpAgents: { bob: { command: "bob", args: ["--acp"] } },
    methodDir: "/abs/pi-review",
    knowledge: { "o/r": { dir: "/evals/knowledge/r", guidelines: ["/evals/g.md"] } },
    maxCostUsd: 2.5,
    runTimeoutMs: 20 * 60_000,
    unverified: "summary",
  });
  assert.equal(parse([{ name: "s", scripts: "scripts/s" }])[0]!.scripts, "/evals/scripts/s");
});

test("each mistake in a variants file is refused", () => {
  assert.throws(() => parseVariants("{", "/"), /not JSON/);
  fails([], /\/variants/);
  fails([{ name: "a b", scripts: "s" }], /\/variants\/0\/name/);
  fails([{ name: "a", scripts: "s", extra: 1 }], /\/variants\/0/);
  fails([{ name: "a", scripts: "s" }, { name: "A", scripts: "s" }], /duplicate variant A/);
  fails([{ name: "a" }], /P-4: no default model/);
  fails([{ name: "a", models: { reviewer: "nomodel" } }], /\/models\/reviewer: model "nomodel" must be/);
  fails([{ name: "a", models: { reviewer: "p/m", judge: "p/m" } }], /\/variants\/0\/models/);
  fails([{ name: "a", scripts: "s", thinking: { reviewer: "huge" } }], /\/thinking\/reviewer/);
  fails([{ name: "a", scripts: "s", runTimeout: "soon" }], /runTimeout: use for example/);
  fails([{ name: "a", scripts: "s", maxCostUsd: 0 }], /maxCostUsd/);
  fails([{ name: "a", scripts: "s", unverified: "drop" }], /unverified/);
  fails([{ name: "a", scripts: "s", knowledge: { "not a repo": {} } }], /"not a repo" is not owner\/name/);
  fails([{ name: "a", scripts: "s", acpAgents: { "-x": { command: "x" } } }], /invalid agent name/);
  fails([{ name: "a", scripts: "s", acpAgents: { x: { command: "" } } }], /acpAgents/);
  fails(Array.from({ length: 11 }, (_, i) => ({ name: `v${i}`, scripts: "s" })), /\/variants/);
});
