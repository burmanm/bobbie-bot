/** The CLI dry-runs the fixture PR end to end with the scripted model (R-1 "done when"). */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { main } from "./main.ts";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "pipeline", "fixtures", "prs", "basic");
const work = realpathSync(mkdtempSync(join(tmpdir(), "review-bot-cli-")));
after(() => rmSync(work, { recursive: true, force: true }));

function io() {
  const out = { stdout: "", stderr: "" };
  return { out, io: { stdout: (s: string) => void (out.stdout += s), stderr: (s: string) => void (out.stderr += s) } };
}

test("review --dry-run --fixture --script prints and writes the would-be review", async () => {
  const out = join(work, "review.json");
  const cap = io();
  const code = await main(
    [
      "review",
      "--dry-run",
      "--fixture",
      FIXTURE,
      "--script",
      join(FIXTURE, "script.json"),
      "--no-modcache",
      "--runs-dir",
      join(work, "runs"),
      "--out",
      out,
      "--quiet",
    ],
    cap.io,
  );
  assert.equal(code, 0, cap.out.stderr);
  const payload = JSON.parse(cap.out.stdout) as { review: { event: string; comments: unknown[] }; check_run: { conclusion: string } };
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), payload);
  assert.equal(payload.review.event, "COMMENT");
  assert.equal(payload.review.comments.length, 2);
  assert.equal(payload.check_run.conclusion, "success");
});

test("usage errors: a fixture without --dry-run, both sources, a bad role", async () => {
  const cap = io();
  assert.equal(await main(["review", "--fixture", FIXTURE], cap.io), 2);
  assert.match(cap.out.stderr, /--fixture needs --dry-run/);
  assert.equal(await main(["review", "--dry-run", "--fixture", FIXTURE, "--pr", "o/r#1"], cap.io), 2);
  assert.equal(await main(["review", "--dry-run", "--fixture", FIXTURE, "--model", "judge=openrouter/x/y"], cap.io), 2);
});

test("usage error: --head without --dry-run is never posted", async () => {
  const cap = io();
  assert.equal(await main(["review", "--pr", "o/r#1", "--head", "abc1234"], cap.io), 2);
  assert.match(cap.out.stderr, /--head needs --dry-run/);
});

test("without a model the run completes neutral instead of picking one (P-4)", async () => {
  const cap = io();
  const code = await main(["review", "--dry-run", "--fixture", FIXTURE, "--no-modcache", "--runs-dir", join(work, "runs"), "--quiet"], cap.io);
  assert.equal(code, 1);
  const payload = JSON.parse(cap.out.stdout) as { check_run: { conclusion: string; output: { summary: string } } };
  assert.equal(payload.check_run.conclusion, "neutral");
  assert.match(payload.check_run.output.summary, /no model is configured for the reviewer role/);
});

test("timeout flags: bad durations and roles are usage errors; a short run deadline gives a partial, neutral review", async () => {
  for (const bad of [["--run-timeout", "soon"], ["--step-timeout", "judge=5m"], ["--idle-timeout", "reviewer=0"]]) {
    const cap = io();
    assert.equal(await main(["review", "--dry-run", "--fixture", FIXTURE, ...bad], cap.io), 2, bad.join(" "));
  }
  const cap = io();
  const code = await main(
    [
      "review",
      "--dry-run",
      "--fixture",
      FIXTURE,
      "--script",
      join(FIXTURE, "script.json"),
      "--no-modcache",
      "--runs-dir",
      join(work, "runs"),
      "--step-timeout",
      "20m",
      "--idle-timeout",
      "verifier=2m",
      "--run-timeout",
      "1ms",
      "--quiet",
    ],
    cap.io,
  );
  assert.equal(code, 1);
  const payload = JSON.parse(cap.out.stdout) as { check_run: { conclusion: string; output: { summary: string } } };
  assert.equal(payload.check_run.conclusion, "neutral");
  assert.match(payload.check_run.output.summary, /run deadline of 1 ms was reached/);
});

test("--head and --as-of: only with --pr, a SHA and a time", async () => {
  const cases: Array<[string[], RegExp]> = [
    [["--fixture", FIXTURE, "--head", "abc1234"], /--head and --as-of need --pr/],
    [["--pr", "o/r#1", "--head", "main"], /invalid --head main/],
    [["--pr", "o/r#1", "--as-of", "2024-01-01T00:00:00Z"], /--as-of needs --head/],
    [["--pr", "o/r#1", "--head", "abc1234", "--as-of", "yesterday"], /invalid --as-of/],
  ];
  for (const [extra, message] of cases) {
    const cap = io();
    assert.equal(await main(["review", "--dry-run", ...extra], cap.io), 2, extra.join(" "));
    assert.match(cap.out.stderr, message);
  }
});

test("malformed --acp-agent and --acp-config are usage errors", async () => {
  const bad = io();
  assert.equal(await main(["review", "--dry-run", "--fixture", FIXTURE, "--acp-agent", "=node"], bad.io), 2);
  assert.match(bad.out.stderr, /--acp-agent must be <name>=<command>/);
  const missing = io();
  assert.equal(await main(["review", "--dry-run", "--fixture", FIXTURE, "--acp-config", join(work, "none.json")], missing.io), 2);
  assert.match(missing.out.stderr, /cannot read --acp-config/);
});

test("--waiting: the gate's JSON line is checked against the record schema (A-6)", async () => {
  const { parseWaiting } = await import("./main.ts");
  assert.deepEqual(parseWaiting('{"headSeenAt":"2026-11-20T09:00:00Z","ci":"passed","required":["build"]}'), { headSeenAt: "2026-11-20T09:00:00Z", ci: "passed", required: ["build"] });
  for (const bad of ["nope", '{"ci":"passed"}', '{"headSeenAt":"yesterday","ci":"passed"}', '{"headSeenAt":"2026-11-20T09:00:00Z","ci":"maybe"}', '{"headSeenAt":"2026-11-20T09:00:00Z","ci":"failed","failed":["a\\nb"]}', '{"headSeenAt":"2026-11-20T09:00:00Z","ci":"passed","extra":1}']) {
    assert.throws(() => parseWaiting(bad), /--waiting/, bad);
  }
});

test("--agent-dir (F-7): settings reach the run; a broken settings.json is a configuration error, not 'no configuration'", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const dir = join(work, "agent");
  mkdirSync(dir);
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ reviewBot: { roles: { reviewer: { tools: ["+fixture_lookup"] } } } }));
  const base = ["review", "--dry-run", "--fixture", FIXTURE, "--script", join(FIXTURE, "script.json"), "--no-modcache", "--runs-dir", join(work, "runs"), "--quiet"];
  const cap = io();
  assert.equal(await main([...base, "--agent-dir", dir], cap.io), 1);
  assert.match(cap.out.stdout, /tools in settings\.json names fixture_lookup, but no packages are listed/);

  writeFileSync(join(dir, "settings.json"), '{"reviewBot": ');
  const broken = io();
  assert.equal(await main([...base, "--agent-dir", dir], broken.io), 1);
  assert.match(broken.out.stderr, /configuration error: .*settings\.json is not valid JSON/);
  assert.equal(broken.out.stdout, "", "nothing ran");
  const missing = io();
  assert.equal(await main([...base, "--agent-dir", join(work, "no-such-dir")], missing.io), 1);
  assert.match(missing.out.stderr, /cannot read/);
});

test("an ACP agent defined only in settings.json reviews, and its usage post-processor fills the record (R-7 steps 2 and 4)", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { DatabaseSync } = await import("node:sqlite");
  const dir = join(work, "agent-acp");
  mkdirSync(dir);
  const db = join(work, "bob.db");
  const conn = new DatabaseSync(db);
  conn.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, env TEXT, costs TEXT); CREATE TABLE messages (id TEXT PRIMARY KEY, task_id TEXT, data TEXT);");
  conn.close();
  const fake = join(dirname(fileURLToPath(import.meta.url)), "..", "agent", "acp", "fake-agent.ts");
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ reviewBot: { acpAgents: { bob: { command: process.execPath, args: [fake, "bob"], env: { FAKE_BOB_DB: "$TEST_BOB_DB" }, usage: { from: "bob", db } } } } }),
  );
  const cap = io();
  const code = await main(
    ["review", "--dry-run", "--fixture", FIXTURE, "--agent-dir", dir, "--model", "reviewer=acp/bob", "--no-modcache", "--runs-dir", join(work, "runs"), "--quiet"],
    cap.io,
    { env: { ...process.env, TEST_BOB_DB: db } },
  );
  assert.equal(code, 0, cap.out.stderr + cap.out.stdout);
  const runs = (await import("node:fs")).readdirSync(join(work, "runs")).map((d) => join(work, "runs", d, "08-record.json"));
  const record = runs.map((f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return undefined; } }).find((r) => r?.run?.steps?.some((s: { configuredModel: string }) => s.configuredModel === "acp/bob"));
  const step = record.run.steps.find((s: { configuredModel: string }) => s.configuredModel === "acp/bob");
  assert.deepEqual(step.servedModels, ["premium-ide"]);
  assert.deepEqual(step.usage.agent, { reader: "bob", status: "ok", billed: false, cost: 0.289056, unit: "usd", contextTokens: 17333 });
  assert.deepEqual(step.usage.sources, { tokens: "none", cost: "post-processor", model: "post-processor" });
  assert.equal(step.usage.costUsd, 0.289056, "bob's cost counts as US dollars (Q-27)");
  assert.equal(step.usageComplete, false);
});

test("--agent-dir with --knowledge-dir (F-7, A-5): knowledge beside the agent directory runs; knowledge inside it is refused", async () => {
  const { cpSync, mkdirSync, writeFileSync } = await import("node:fs");
  const agent = join(work, "agent-knowledge", "agent");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "settings.json"), "{}");
  const base = ["review", "--dry-run", "--fixture", FIXTURE, "--script", join(FIXTURE, "script.json"), "--no-modcache", "--runs-dir", join(work, "runs"), "--quiet", "--agent-dir", agent];
  const knowledge = join(work, "agent-knowledge", "knowledge");
  cpSync(join(FIXTURE, "base"), knowledge, { recursive: true });
  const ok = io();
  assert.equal(await main([...base, "--knowledge-dir", knowledge], ok.io), 0, ok.out.stderr);

  // The action's layout before the fix: knowledge/ inside the agent directory.
  const inside = join(agent, "knowledge");
  cpSync(knowledge, inside, { recursive: true });
  const refused = io();
  assert.equal(await main([...base, "--knowledge-dir", inside], refused.io), 1);
  assert.match(refused.out.stderr, /configuration error: the agent directory resolves to .*, which overlaps the read root .*knowledge \(F-7\)/);
});

test("--rules-dir (R-9): rules beside the agent directory run and are recorded; rules inside it are refused; a rules directory with no commit is refused", async () => {
  const { mkdirSync, readFileSync, readdirSync, writeFileSync } = await import("node:fs");
  const root = join(work, "agent-rules");
  const agent = join(root, "agent");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "settings.json"), "{}");
  const runs = join(root, "runs");
  const base = ["review", "--dry-run", "--fixture", FIXTURE, "--script", join(FIXTURE, "script.json"), "--no-modcache", "--runs-dir", runs, "--quiet", "--agent-dir", agent];
  const sha = "3".repeat(40);
  const rules = join(root, "rules");
  mkdirSync(join(rules, "org"), { recursive: true });
  writeFileSync(join(rules, "org", "REVIEW.md"), "# Organization\n");
  const ok = io();
  assert.equal(await main([...base, "--rules-dir", rules, "--rules-ref", `example/rules@${sha}`], ok.io), 0, ok.out.stderr);
  const run = readdirSync(runs).find((d) => d.startsWith("run-"))!;
  const record = JSON.parse(readFileSync(join(runs, run, "08-record.json"), "utf8")) as { run: { versions: { rules?: unknown } } };
  assert.deepEqual(record.run.versions.rules, { repo: "example/rules", sha });

  const unnamed = io();
  assert.equal(await main([...base, "--rules-dir", rules], unnamed.io), 1);
  assert.match(unnamed.out.stderr + unnamed.out.stdout, /--rules-ref/);

  const inside = join(agent, "rules");
  mkdirSync(join(inside, "org"), { recursive: true });
  const refused = io();
  assert.equal(await main([...base, "--rules-dir", inside, "--rules-ref", `example/rules@${sha}`], refused.io), 1);
  assert.match(refused.out.stderr, /overlaps the read root .*rules \(F-7\)/);
});

test("pi's thinking levels, the run-timeout ceiling, and help text that no longer says the YAML overrides", async () => {
  const base = ["review", "--dry-run", "--fixture", FIXTURE, "--script", join(FIXTURE, "script.json"), "--no-modcache", "--runs-dir", join(work, "runs"), "--quiet"];
  const ok = io();
  assert.equal(await main([...base, "--thinking", "reviewer=xhigh", "--thinking", "verifier=max", "--max-run-timeout", "30m"], ok.io), 0, ok.out.stderr);
  const bad = io();
  assert.equal(await main([...base, "--thinking", "reviewer=ultra"], bad.io), 2);
  assert.match(bad.out.stderr, /invalid thinking level: ultra \(use off, minimal, low, medium, high, xhigh, max\)/);
  assert.equal(await main([...base, "--max-run-timeout", "soon"], io().io), 2);
  const help = io();
  assert.equal(await main(["--help"], help.io), 0);
  assert.doesNotMatch(help.out.stdout, /overrides? (it|them|the)\b|review-bot\.yaml[^\n]*overrides/);
  assert.match(help.out.stdout, /--agent-dir <dir>/);
  assert.match(help.out.stdout, /can only\s+narrow/);
});
