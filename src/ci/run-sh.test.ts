/**
 * `action/run.sh` with a fake `docker`: which environment, mounts and
 * arguments each container gets (C-3, C-3a, C-5). No Docker needed.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { runnerCommands } from "./workflow-commands-testing.ts";

const ACTION = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "action");
const work = realpathSync(mkdtempSync(join(tmpdir(), "review-bot-runsh-")));
after(() => rmSync(work, { recursive: true, force: true }));

const FAKE_DOCKER = `#!/usr/bin/env bash
# Records each call as one line of NUL-free, tab-joined argv.
(IFS=$'\\t'; echo "$*") >> "$FAKE_LOG"
# The GitHub token each call ran with, one line per call (C-5).
echo "\${GH_TOKEN:-}" >> "$FAKE_LOG.tokens"
[[ "$1" == image ]] && exit "\${FAKE_IMAGE_MISSING:-0}"
[[ "$1" == rm ]] && exit 0
# What a container prints: PR and model text (H-55).
if [[ "$1" == run ]]; then printf '%s' "\${FAKE_STDOUT:-}"; printf '%s' "\${FAKE_STDERR:-}" >&2; fi
prev=""
for a in "$@"; do
  if [[ "$prev" == -v && "$a" == *:/github/out ]]; then
    d="\${a%:/github/out}"
    printf 'review=%s\\nhead-sha=%s\\n' "\${FAKE_REVIEW:-true}" "$(printf 'a%.0s' {1..40})" > "$d/output"
    echo "gate summary" > "$d/summary.md"
  fi
  # fetch-agent-dir writes the directory (F-7).
  if [[ "$prev" == -v && "$a" == *:/agent-out ]]; then mkdir -p "\${a%:/agent-out}/dir"; fi
  prev="$a"
done
# fetch-agent-dir: its --dest under the /agent-out mount, with FAKE_FETCH_FILES in it.
if [[ " $* " == *" fetch-agent-dir "* ]]; then
  host="" dest="" p=""
  for a in "$@"; do
    [[ "$p" == -v && "$a" == *:/agent-out ]] && host="\${a%:/agent-out}"
    [[ "$p" == --dest ]] && dest="$a"
    p="$a"
  done
  d="$host\${dest#/agent-out}"
  mkdir -p "$d"
  for f in \${FAKE_FETCH_FILES:-}; do echo x > "$d/$f"; done
  echo "fetched from o/r@$(printf 'c%.0s' {1..40})" >&2
fi
[[ " $* " == *" launch --pr "* ]] && exit "\${FAKE_EXIT:-0}"
exit 0
`;
const FAKE_TIMEOUT = `#!/usr/bin/env bash
while [[ "$1" == --* ]]; do shift; done
shift
exec "$@"
`;

let n = 0;
function setup() {
  const dir = join(work, `t${n++}`);
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "docker"), FAKE_DOCKER);
  writeFileSync(join(bin, "timeout"), FAKE_TIMEOUT);
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "timeout"), 0o755);
  writeFileSync(join(dir, "event.json"), "{}");
  writeFileSync(join(dir, "output"), "");
  writeFileSync(join(dir, "summary"), "");
  return { dir, bin, log: join(dir, "docker.log") };
}

function run(
  s: ReturnType<typeof setup>,
  env: Record<string, string>,
  mode = "run",
  actionDir = ACTION,
): Promise<{ code: number; stderr: string; out: string; err: string; calls: string[][]; tokens: string[] }> {
  return new Promise((done) => {
    execFile(
      "bash",
      [join(actionDir, "run.sh"), mode],
      {
        // The workspace: relative inputs (store-dir) resolve here.
        cwd: s.dir,
        env: {
          PATH: `${s.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
          RUNNER_TEMP: s.dir,
          GITHUB_ACTION_PATH: actionDir,
          GITHUB_EVENT_PATH: join(s.dir, "event.json"),
          GITHUB_OUTPUT: join(s.dir, "output"),
          GITHUB_STEP_SUMMARY: join(s.dir, "summary"),
          GITHUB_RUN_ID: "99",
          FAKE_LOG: s.log,
          GH_TOKEN: "ghs_secret_github_token",
          RB_REPO: "k8ssandra/cass-operator",
          ...env,
        },
      },
      (error, stdout, stderr) => {
        let calls: string[][] = [];
        let tokens: string[] = [];
        try {
          calls = readFileSync(s.log, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
          tokens = readFileSync(`${s.log}.tokens`, "utf8").split("\n").slice(0, calls.length);
        } catch {
          calls = [];
        }
        // Both streams are the step log; `out` and `err` keep them apart (H-55).
        done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stderr: `${String(stdout)}${String(stderr)}`, out: String(stdout), err: String(stderr), calls, tokens });
      },
    );
  });
}

const flagValues = (argv: string[], flag: string) => argv.flatMap((a, i) => (argv[i - 1] === flag ? [a] : []));

test("gate: token passed by name, event read-only, well-formed outputs forwarded", async () => {
  const s = setup();
  const r = await run(s, { RB_COMMAND: "gate", RB_NAME: "main", RB_AUTH_LABEL: "ai-review/approved", RB_AUTH_LIFETIME: "per-pr" });
  assert.equal(r.code, 0, r.stderr);
  const argv = r.calls[0]!;
  assert.ok(flagValues(argv, "-e").includes("GH_TOKEN"));
  assert.ok(!argv.join(" ").includes("ghs_secret_github_token"));
  assert.ok(flagValues(argv, "-v").includes(`${join(s.dir, "event.json")}:/github/event.json:ro`));
  assert.deepEqual(argv.slice(argv.indexOf("review-bot-action:local") + 1), ["gate", "--repo", "k8ssandra/cass-operator", "--name", "main", "--records-dir", "/github/out/records", "--label", "ai-review/approved", "--lifetime", "per-pr"]);
  assert.match(readFileSync(join(s.dir, "output"), "utf8"), /^review=true\nhead-sha=a{40}\n$/);
  assert.match(readFileSync(join(s.dir, "summary"), "utf8"), /gate summary/);
});

test("review: extraction offline and keyless; the review gets the snapshot read-only and only named provider keys", async () => {
  const s = setup();
  mkdirSync(join(s.dir, "review-bot", "in"), { recursive: true });
  writeFileSync(join(s.dir, "review-bot", "in", "snapshot.tar.gz"), "");
  const r = await run(s, {
    RB_COMMAND: "review",
    RB_PR: "1021",
    RB_NAME: "main",
    RB_MODELS: "reviewer=openrouter/vendor/model-a\n  verifier=openrouter/vendor/model-b  \n",
    RB_THINKING: "verifier=low",
    RB_MAX_COST: "3",
    RB_TIMEOUT_MINUTES: "30",
    OPENROUTER_API_KEY: "sk-or-secret",
    UNRELATED_SECRET: "nope",
  });
  assert.equal(r.code, 0, r.stderr);
  const runs = r.calls.filter((c) => c[0] === "run");
  assert.equal(runs.length, 2);
  const [unpack, review] = runs as [string[], string[]];
  assert.ok(unpack.includes("--network") && flagValues(unpack, "--network").includes("none"));
  assert.ok(!flagValues(unpack, "-e").some((e) => e.startsWith("GH_TOKEN") || e.startsWith("OPENROUTER")));
  assert.ok(unpack.includes("unpack-snapshot"));

  const env = flagValues(review, "-e");
  assert.ok(env.includes("GH_TOKEN") && env.includes("OPENROUTER_API_KEY") && env.includes("PI_OFFLINE=1"));
  assert.ok(!env.some((e) => e.startsWith("UNRELATED_SECRET")));
  assert.ok(!review.join(" ").includes("sk-or-secret") && !review.join(" ").includes("ghs_secret"));
  assert.ok(flagValues(review, "-v").includes(`${join(s.dir, "review-bot", "snapshot")}:/snapshot:ro`));
  for (const f of ["--cap-drop", "--read-only", "--security-opt"]) assert.ok(review.includes(f), f);
  const cli = review.slice(review.indexOf("review-bot-action:local") + 1);
  assert.deepEqual(cli, [
    // The pi command /review-bot through the launcher (F-3), not the plain CLI.
    "launch", "--pr", "k8ssandra/cass-operator#1021", "--snapshot-dir", "/snapshot", "--runs-dir", "/runs", "--name", "main",
    "--model", "reviewer=openrouter/vendor/model-a", "--model", "verifier=openrouter/vendor/model-b", "--thinking", "verifier=low", "--max-cost", "3",
    // 30 min step: container stopped at 29 min, run deadline at most 2 min inside that (S-9).
    "--max-run-timeout", "1620s",
  ]);
  assert.ok(!cli.includes("--dry-run"));
});

test("central rules (R-9, C-5): the gate fetches them after deciding to review, in a container that alone gets the rules token", async () => {
  const s = setup();
  const pinned = "c".repeat(40);
  const r = await run(s, { RB_COMMAND: "gate", RB_RULES_REPO: "k8ssandra/review-rules", RB_RULES_REF: pinned, RB_RULES_TOKEN: "ghs_rules_only_token" });
  assert.equal(r.code, 0, r.stderr);
  const runs = r.calls.map((c, i) => ({ c, token: r.tokens[i] })).filter((x) => x.c[0] === "run");
  assert.equal(runs.length, 2, "the gate, then the fetch");
  const [gate, fetch] = runs as [{ c: string[]; token: string }, { c: string[]; token: string }];
  assert.ok(gate.c.includes("gate"));
  assert.equal(gate.token, "ghs_secret_github_token", "the gate container runs with the gate's token");
  assert.ok(!flagValues(gate.c, "-e").some((e) => e.startsWith("RB_RULES")));
  assert.equal(fetch.token, "ghs_rules_only_token", "the fetch gets the rules token as GH_TOKEN");
  assert.ok(!fetch.c.join(" ").includes("ghs_rules_only_token"), "by name, never in argv");
  assert.deepEqual(flagValues(fetch.c, "-e").sort(), ["GH_TOKEN", "GITHUB_API_URL", "HOME=/tmp"]);
  assert.deepEqual(flagValues(fetch.c, "-v"), [`${join(s.dir, "review-bot", "rules-out")}:/rules-out`]);
  for (const f of ["--cap-drop", "--read-only", "--security-opt"]) assert.ok(fetch.c.includes(f), f);
  assert.deepEqual(fetch.c.slice(fetch.c.indexOf("review-bot-action:local") + 1), [
    "fetch-rules", "--repo", "k8ssandra/review-rules", "--for", "k8ssandra/cass-operator", "--dest", "/rules-out/rules", "--ref", pinned,
  ]);

  // Not reviewed now: nothing fetched. No token, or bad inputs: refused.
  const skipped = await run(setup(), { RB_COMMAND: "gate", RB_RULES_REPO: "k8ssandra/review-rules", RB_RULES_TOKEN: "t", FAKE_REVIEW: "false" });
  assert.equal(skipped.code, 0, skipped.stderr);
  assert.ok(!skipped.calls.some((c) => c.includes("fetch-rules")));
  const noToken = await run(setup(), { RB_COMMAND: "gate", RB_RULES_REPO: "k8ssandra/review-rules" });
  assert.notEqual(noToken.code, 0);
  assert.match(noToken.stderr, /rules-token is empty/);
  for (const bad of [{ RB_RULES_REPO: "review-rules" }, { RB_RULES_REPO: "o/r;x" }, { RB_RULES_REPO: "o/r", RB_RULES_REF: "main" }]) {
    const x = await run(setup(), { RB_COMMAND: "gate", RB_RULES_TOKEN: "t", ...bad });
    assert.equal(x.code, 2, JSON.stringify(bad));
    assert.ok(!x.calls.some((c) => c[0] === "run"), "refused before any container");
  }
});

test("central rules (R-9): the review mounts the downloaded copy read-only at /rules and passes --rules-dir; without it the step fails", async () => {
  const s = setup();
  mkdirSync(join(s.dir, "review-bot", "in"), { recursive: true });
  writeFileSync(join(s.dir, "review-bot", "in", "snapshot.tar.gz"), "");
  mkdirSync(join(s.dir, "review-bot", "rules-in", "org"), { recursive: true });
  writeFileSync(join(s.dir, "review-bot", "rules-in", "rules.json"), "{}");
  const env = { RB_COMMAND: "review", RB_PR: "1021", RB_RULES_REPO: "k8ssandra/review-rules", RB_RULES_TOKEN: "ghs_rules_only_token" };
  const r = await run(s, env);
  assert.equal(r.code, 0, r.stderr);
  const review = r.calls.filter((c) => c[0] === "run").at(-1)!;
  assert.ok(flagValues(review, "-v").includes(`${join(s.dir, "review-bot", "rules-in")}:/rules:ro`));
  const cli = review.slice(review.indexOf("review-bot-action:local") + 1);
  assert.deepEqual(flagValues(cli, "--rules-dir"), ["/rules"]);
  assert.ok(!r.calls.some((c) => c.includes("fetch-rules")), "the review job never fetches");
  assert.ok(!r.tokens.includes("ghs_rules_only_token"), "the rules token reaches no container of the review job");

  const missing = setup();
  mkdirSync(join(missing.dir, "review-bot", "in"), { recursive: true });
  writeFileSync(join(missing.dir, "review-bot", "in", "snapshot.tar.gz"), "");
  const m = await run(missing, env);
  assert.notEqual(m.code, 0);
  assert.match(m.stderr, /has no rules\.json/);
});

test("review: refuses GitHub tokens as provider keys, malformed models, a missing snapshot", async () => {
  const s = setup();
  mkdirSync(join(s.dir, "review-bot", "in"), { recursive: true });
  writeFileSync(join(s.dir, "review-bot", "in", "snapshot.tar.gz"), "");
  const base = { RB_COMMAND: "review", RB_PR: "5" };
  assert.equal((await run(s, { ...base, RB_PROVIDER_ENV: "OPENROUTER_API_KEY,GITHUB_TOKEN" })).code, 2);
  assert.equal((await run(s, { ...base, RB_MODELS: "judge=openrouter/x" })).code, 2);
  assert.equal((await run(s, { ...base, RB_MODELS: "reviewer=a b" })).code, 2);
  assert.equal((await run(s, { ...base, RB_PR: "5; rm -rf /" })).code, 2);
  const empty = setup();
  assert.equal((await run(empty, base)).code, 2);
});

test("review: exit 1 (neutral, check completed) keeps the step green; a timeout fails it", async () => {
  const s = setup();
  mkdirSync(join(s.dir, "review-bot", "in"), { recursive: true });
  writeFileSync(join(s.dir, "review-bot", "in", "snapshot.tar.gz"), "");
  const neutral = await run(s, { RB_COMMAND: "review", RB_PR: "5", FAKE_EXIT: "1" });
  assert.equal(neutral.code, 0);
  assert.match(neutral.stderr, /could not complete; ai-review\/main is neutral/);
  assert.equal((await run(s, { RB_COMMAND: "review", RB_PR: "5", FAKE_EXIT: "124" })).code, 1);
});

test("complete-check and remove-label validate their inputs", async () => {
  const s = setup();
  assert.equal((await run(s, { RB_COMMAND: "complete-check", RB_HEAD_SHA: "abc" })).code, 2);
  assert.equal((await run(s, { RB_COMMAND: "complete-check", RB_HEAD_SHA: "a".repeat(40), RB_OUTCOME: "x;y" })).code, 2);
  const ok = await run(s, { RB_COMMAND: "complete-check", RB_HEAD_SHA: "a".repeat(40), RB_OUTCOME: "cancelled" });
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(ok.calls.at(-1)!.slice(-8), ["complete-check", "--repo", "k8ssandra/cass-operator", "--name", "main", "--head-sha", "a".repeat(40), "--outcome", "cancelled"].slice(-8));
  assert.equal((await run(s, { RB_COMMAND: "remove-label" })).code, 2);
  assert.equal((await run(s, { RB_COMMAND: "nope" })).code, 2);
});

test("harvest (A-7): GH_TOKEN by name, only the store directory mounted read-write, inputs validated", async () => {
  const s = setup();
  const ok = await run(s, { RB_COMMAND: "harvest", RB_STORE_DIR: "reports/review-bot", RB_SINCE: "2026-11-01T00:00:00Z", RB_PR: "7" });
  assert.equal(ok.code, 0, ok.stderr);
  const argv = ok.calls.at(-1)!;
  assert.ok(flagValues(argv, "-e").includes("GH_TOKEN"));
  assert.ok(!argv.join(" ").includes("ghs_secret_github_token"));
  const mounts = flagValues(argv, "-v");
  assert.deepEqual(mounts, [`${join(s.dir, "reports", "review-bot")}:/store`]);
  assert.ok(existsSync(join(s.dir, "reports", "review-bot")));
  assert.deepEqual(argv.slice(argv.indexOf("review-bot-action:local") + 1), [
    "harvest", "--store", "/store", "--name", "main", "--workflow", ".github/workflows/review-bot.yml",
    "--repo", "k8ssandra/cass-operator", "--since", "2026-11-01T00:00:00Z", "--pr", "7",
  ]);
  // repos (the reports repository's harvest) replaces repo; spaces or newlines.
  const many = await run(s, { RB_COMMAND: "harvest", RB_STORE_DIR: "review-bot", RB_REPOS: "o/a  o/b\nother/c\n" });
  assert.equal(many.code, 0, many.stderr);
  assert.deepEqual(flagValues(many.calls.at(-1)!, "--repo"), ["o/a", "o/b", "other/c"]);
  const labelled = await run(s, { RB_COMMAND: "harvest", RB_STORE_DIR: "review-bot", RB_HUMAN_LABEL: "needs review" });
  assert.equal(labelled.code, 0, labelled.stderr);
  assert.deepEqual(flagValues(labelled.calls.at(-1)!, "--human-label"), ["needs review"]);
  const metrics = await run(s, { RB_COMMAND: "harvest", RB_STORE_DIR: "review-bot", RB_METRICS: "true" });
  assert.equal(metrics.code, 0, metrics.stderr);
  assert.deepEqual(flagValues(metrics.calls.at(-1)!, "--metrics-out"), ["/store/.metrics/main.prom"]);
  assert.deepEqual(flagValues(labelled.calls.at(-1)!, "--metrics-out"), [], "off by default");
  for (const bad of [
    { RB_STORE_DIR: "" },
    { RB_STORE_DIR: "/abs" },
    { RB_STORE_DIR: "reports/../x" },
    { RB_STORE_DIR: "s", RB_SINCE: "yesterday" },
    { RB_STORE_DIR: "s", RB_WORKFLOW: "../x.yml" },
    { RB_STORE_DIR: "s", RB_PR: "x" },
    { RB_STORE_DIR: "s", RB_REPOS: "o/a ../b" },
    { RB_STORE_DIR: "s", RB_REPOS: "o/a o/b", RB_PR: "7" },
    { RB_STORE_DIR: "s", RB_HUMAN_LABEL: " leading" },
    { RB_STORE_DIR: "s", RB_HUMAN_LABEL: "x".repeat(51) },
    { RB_STORE_DIR: "s", RB_HUMAN_LABEL: "a\u0007b" },
    { RB_STORE_DIR: "s", RB_METRICS: "yes" },
  ]) {
    assert.equal((await run(s, { RB_COMMAND: "harvest", ...bad })).code, 2, JSON.stringify(bad));
  }
});

test("learn (R-5): the store read-only, the out directory read-write, GH_TOKEN by name, inputs validated", async () => {
  const s = setup();
  mkdirSync(join(s.dir, "reports", "review-bot"), { recursive: true });
  const ok = await run(s, { RB_COMMAND: "learn", RB_STORE_DIR: "reports/review-bot", RB_OUT_DIR: "learn-out", RB_REPOS: "o/a\no/b", RB_SINCE: "2026-09-01" });
  assert.equal(ok.code, 0, ok.stderr);
  const argv = ok.calls.at(-1)!;
  assert.ok(flagValues(argv, "-e").includes("GH_TOKEN"));
  assert.ok(!argv.join(" ").includes("ghs_secret_github_token"));
  assert.deepEqual(flagValues(argv, "-v"), [`${join(s.dir, "reports", "review-bot")}:/store:ro`, `${join(s.dir, "learn-out")}:/out`]);
  assert.deepEqual(argv.slice(argv.indexOf("review-bot-action:local") + 1), [
    "learn", "report", "--store", "/store", "--name", "main", "--from-github", "--out", "/out", "--repo", "o/a", "--repo", "o/b", "--since", "2026-09-01",
  ]);
  // R-9: shared lessons name the rules repository; nothing is fetched from it.
  const rules = await run(s, { RB_COMMAND: "learn", RB_STORE_DIR: "reports/review-bot", RB_OUT_DIR: "learn-out", RB_RULES_REPO: "o/review-rules" });
  assert.equal(rules.code, 0, rules.stderr);
  assert.deepEqual(flagValues(rules.calls.at(-1)!, "--rules-repo"), ["o/review-rules"]);
  assert.ok(!rules.calls.some((c) => c.includes("fetch-rules")));
  for (const bad of [
    { RB_STORE_DIR: "missing", RB_OUT_DIR: "o" },
    { RB_STORE_DIR: "reports/review-bot", RB_OUT_DIR: "" },
    { RB_STORE_DIR: "reports/review-bot", RB_OUT_DIR: "../x" },
    { RB_STORE_DIR: "/abs", RB_OUT_DIR: "o" },
    { RB_STORE_DIR: "reports/review-bot", RB_OUT_DIR: "o", RB_SINCE: "last week" },
    { RB_STORE_DIR: "reports/review-bot", RB_OUT_DIR: "o", RB_REPOS: "o/a ../b" },
  ]) {
    assert.equal((await run(s, { RB_COMMAND: "learn", ...bad })).code, 2, JSON.stringify(bad));
  }
});

test("learn-propose (R-5): the store read-only, GH_TOKEN by name, no provider key, max-open checked", async () => {
  const s = setup();
  mkdirSync(join(s.dir, "reports", "review-bot"), { recursive: true });
  const ok = await run(s, { RB_COMMAND: "learn-propose", RB_STORE_DIR: "reports/review-bot", RB_REPOS: "o/a o/b", RB_MAX_OPEN: "1", OPENROUTER_API_KEY: "sk-or-secret" });
  assert.equal(ok.code, 0, ok.stderr);
  const argv = ok.calls.at(-1)!;
  assert.deepEqual(flagValues(argv, "-v"), [`${join(s.dir, "reports", "review-bot")}:/store:ro`]);
  assert.ok(!flagValues(argv, "-e").includes("OPENROUTER_API_KEY"));
  assert.deepEqual(argv.slice(argv.indexOf("review-bot-action:local") + 1), ["learn", "propose", "--store", "/store", "--name", "main", "--repo", "o/a", "--repo", "o/b", "--max-open", "1"]);
  // R-9: proposals for the rules repository are opened there only when it is named.
  const rules = await run(s, { RB_COMMAND: "learn-propose", RB_STORE_DIR: "reports/review-bot", RB_RULES_REPO: "o/review-rules" });
  assert.deepEqual(flagValues(rules.calls.at(-1)!, "--rules-repo"), ["o/review-rules"]);
  assert.equal((await run(s, { RB_COMMAND: "learn-propose", RB_STORE_DIR: "reports/review-bot", RB_RULES_REPO: "o/r x" })).code, 2);
  assert.equal((await run(s, { RB_COMMAND: "learn-propose", RB_STORE_DIR: "reports/review-bot", RB_MAX_OPEN: "two" })).code, 2);
  assert.equal((await run(s, { RB_COMMAND: "learn-propose", RB_STORE_DIR: "nope" })).code, 2);
});

test("console (R-8): the store read-only, an empty out directory, no token, no key, no network", async () => {
  const s = setup();
  mkdirSync(join(s.dir, "reports", "review-bot"), { recursive: true });
  const ok = await run(s, { RB_COMMAND: "console", RB_STORE_DIR: "reports/review-bot", RB_OUT_DIR: "console-out", OPENROUTER_API_KEY: "sk-or-secret" });
  assert.equal(ok.code, 0, ok.stderr);
  const argv = ok.calls.at(-1)!;
  assert.deepEqual(flagValues(argv, "-v"), [`${join(s.dir, "reports", "review-bot")}:/store:ro`, `${join(s.dir, "console-out")}:/out`]);
  assert.deepEqual(flagValues(argv, "--network"), ["none"]);
  assert.ok(!flagValues(argv, "-e").some((e) => e.startsWith("GH_TOKEN") || e.startsWith("OPENROUTER")));
  assert.deepEqual(argv.slice(argv.indexOf("review-bot-action:local") + 1), ["console", "--store", "/store", "--out", "/out", "--name", "main"]);
  writeFileSync(join(s.dir, "console-out", "old.html"), "");
  assert.equal((await run(s, { RB_COMMAND: "console", RB_STORE_DIR: "reports/review-bot", RB_OUT_DIR: "console-out" })).code, 2, "a non-empty out directory");
  assert.equal((await run(s, { RB_COMMAND: "console", RB_STORE_DIR: "missing", RB_OUT_DIR: "x" })).code, 2);
  assert.equal((await run(s, { RB_COMMAND: "console", RB_STORE_DIR: "reports/review-bot", RB_OUT_DIR: "../x" })).code, 2);
});

test("learn-publish (R-5): the out directory read-only, the issue in repo, nothing else", async () => {
  const s = setup();
  mkdirSync(join(s.dir, "learn-out"), { recursive: true });
  const ok = await run(s, { RB_COMMAND: "learn-publish", RB_OUT_DIR: "learn-out", RB_REPO: "o/reports" });
  assert.equal(ok.code, 0, ok.stderr);
  const argv = ok.calls.at(-1)!;
  assert.deepEqual(flagValues(argv, "-e").filter((e) => e === "GH_TOKEN"), ["GH_TOKEN"]);
  assert.deepEqual(flagValues(argv, "-v"), [`${join(s.dir, "learn-out")}:/out:ro`]);
  assert.deepEqual(argv.slice(argv.indexOf("review-bot-action:local") + 1), ["learn", "publish", "--dir", "/out", "--issue-repo", "o/reports", "--name", "main"]);
  assert.equal((await run(s, { RB_COMMAND: "learn-publish", RB_OUT_DIR: "missing" })).code, 2);
});

test("gate: CI-wait inputs become flags; --ignore-ci only on a manual dispatch; bad values refused", async () => {
  const s = setup();
  const r = await run(s, { RB_COMMAND: "gate", RB_CI_REQUIRE: "build, lint", RB_CI_ON_FAILURE: "review", RB_CI_TIMEOUT: "3h", RB_IGNORE_CI: "true", GITHUB_EVENT_NAME: "workflow_dispatch" });
  assert.equal(r.code, 0, r.stderr);
  const cli = r.calls[0]!.slice(r.calls[0]!.indexOf("review-bot-action:local") + 1);
  assert.deepEqual(cli.slice(-7), ["--ci-require", "build, lint", "--ci-on-failure", "review", "--ci-timeout", "3h", "--ignore-ci"]);
  const push = await run(setup(), { RB_COMMAND: "gate", RB_IGNORE_CI: "true", GITHUB_EVENT_NAME: "pull_request_target" });
  assert.ok(!push.calls[0]!.includes("--ignore-ci"));
  for (const bad of [{ RB_CI_ON_FAILURE: "maybe" }, { RB_CI_TIMEOUT: "6h; id" }, { RB_CI_REQUIRE: "a\tb" }]) {
    assert.equal((await run(setup(), { RB_COMMAND: "gate", ...bad })).code, 2, JSON.stringify(bad));
  }
});

test("review: the gate's waiting line and no-history are passed on; a multi-line waiting value is refused", async () => {
  const mk = () => {
    const s = setup();
    mkdirSync(join(s.dir, "review-bot", "in"), { recursive: true });
    writeFileSync(join(s.dir, "review-bot", "in", "snapshot.tar.gz"), "");
    return s;
  };
  const waiting = '{"headSeenAt":"2026-11-20T09:00:00Z","ci":"passed"}';
  const r = await run(mk(), { RB_COMMAND: "review", RB_PR: "5", RB_WAITING: waiting, RB_NO_HISTORY: "true" });
  assert.equal(r.code, 0, r.stderr);
  const review = r.calls.filter((c) => c[0] === "run")[1]!;
  assert.deepEqual(flagValues(review, "--waiting"), [waiting]);
  assert.ok(review.includes("--no-history"));
  assert.equal((await run(mk(), { RB_COMMAND: "review", RB_PR: "5", RB_WAITING: '{"a":\n1}' })).code, 2);
});

test("image (C-4): a digest in image.lock is pulled, never built; no digest builds; a tag is refused", async () => {
  const actionDir = (lock: string) => {
    const d = join(work, `action${n++}`);
    mkdirSync(d);
    writeFileSync(join(d, "run.sh"), readFileSync(join(ACTION, "run.sh")));
    writeFileSync(join(d, "image.lock"), lock);
    return d;
  };
  const ref = `ghcr.io/example/review-bot-action@sha256:${"e".repeat(64)}`;
  const pulled = await run(setup(), { FAKE_IMAGE_MISSING: "1" }, "build", actionDir(`# comment\n\n${ref}\n`));
  assert.equal(pulled.code, 0, pulled.stderr);
  assert.deepEqual(pulled.calls.map((c) => c[0]), ["image", "pull", "tag"]);
  assert.deepEqual(pulled.calls[1], ["pull", "--quiet", ref]);
  assert.deepEqual(pulled.calls[2], ["tag", ref, "review-bot-action:local"]);

  const built = await run(setup(), { FAKE_IMAGE_MISSING: "1" }, "build", actionDir("# no image published yet\n"));
  assert.equal(built.code, 0, built.stderr);
  assert.deepEqual(built.calls.map((c) => c[0]), ["image", "build"]);
  // The input wins over the lock: "build", or another digest.
  const forced = await run(setup(), { FAKE_IMAGE_MISSING: "1", RB_IMAGE: "build" }, "build", actionDir(`${ref}\n`));
  assert.deepEqual(forced.calls.map((c) => c[0]), ["image", "build"]);
  for (const bad of ["ghcr.io/example/review-bot-action:latest", `ghcr.io/example/x@sha256:${"e".repeat(63)}`, `${ref};id`]) {
    const r = await run(setup(), { FAKE_IMAGE_MISSING: "1", RB_IMAGE: bad }, "build", actionDir(""));
    assert.equal(r.code, 2, bad);
    assert.ok(!r.calls.some((c) => c[0] === "pull" || c[0] === "build"), bad);
  }
  // The repository's own lock names no image or exactly one digest.
  const lock = readFileSync(join(ACTION, "image.lock"), "utf8").split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));
  assert.ok(lock.length === 0 || (lock.length === 1 && /@sha256:[0-9a-f]{64}$/.test(lock[0]!.trim())), lock.join("|"));
});

test("agent directory (F-7): the gate fetches it from the default branch or a pinned commit and mounts it read-only", async () => {
  const s = setup();
  const r = await run(s, { RB_COMMAND: "gate", RB_AGENT_DIR: ".github/review-bot" });
  assert.equal(r.code, 0, r.stderr);
  const [fetch, gate] = r.calls.filter((c) => c[0] === "run") as [string[], string[]];
  assert.deepEqual(fetch.slice(fetch.indexOf("review-bot-action:local") + 1), ["fetch-agent-dir", "--path", ".github/review-bot", "--dest", "/agent-out/dir", "--repo", "k8ssandra/cass-operator"]);
  assert.ok(flagValues(fetch, "-e").includes("GH_TOKEN") && !flagValues(fetch, "-e").some((e) => e.startsWith("OPENROUTER")));
  assert.ok(flagValues(gate, "-v").includes(`${join(s.dir, "review-bot", "agent", "dir")}:/agent:ro`));
  assert.deepEqual(flagValues(gate, "--agent-dir"), ["/agent"]);
  assert.ok(!gate.includes("--label") && !gate.includes("--lifetime"), "unset inputs leave settings.json's values");

  const pinned = await run(setup(), { RB_COMMAND: "gate", RB_AGENT_DIR: "agent", RB_AGENT_DIR_REPO: `org/config@${"e".repeat(40)}` });
  assert.equal(pinned.code, 0, pinned.stderr);
  const f = pinned.calls.find((c) => c.includes("fetch-agent-dir"))!;
  assert.deepEqual(f.slice(f.indexOf("fetch-agent-dir")), ["fetch-agent-dir", "--path", "agent", "--dest", "/agent-out/dir", "--repo", "org/config", "--ref", "e".repeat(40)]);

  for (const bad of [{ RB_AGENT_DIR: "../etc" }, { RB_AGENT_DIR: "/abs" }, { RB_AGENT_DIR: "a/./b" }, { RB_AGENT_DIR: "a b" }, { RB_AGENT_DIR: "a", RB_AGENT_DIR_REPO: "org/config@main" }, { RB_AGENT_DIR: "a", RB_AGENT_DIR_REPO: "org/config" }]) {
    const res = await run(setup(), { RB_COMMAND: "gate", ...bad });
    assert.equal(res.code, 2, JSON.stringify(bad));
    assert.ok(!res.calls.some((c) => c.includes("fetch-agent-dir")), JSON.stringify(bad));
  }
});

test("agent directory (F-7): the review unpacks the setup job's archive offline and mounts it read-only; never fetches; without it the step fails", async () => {
  const mk = () => {
    const s = setup();
    mkdirSync(join(s.dir, "review-bot", "in"), { recursive: true });
    writeFileSync(join(s.dir, "review-bot", "in", "snapshot.tar.gz"), "");
    return s;
  };
  const s = mk();
  mkdirSync(join(s.dir, "review-bot", "agent-in"), { recursive: true });
  writeFileSync(join(s.dir, "review-bot", "agent-in", "agent-dir.tar.gz"), "");
  // The gate's copy is not what the review uses, even when present.
  mkdirSync(join(s.dir, "review-bot", "agent", "dir"), { recursive: true });
  const r = await run(s, { RB_COMMAND: "review", RB_PR: "5", RB_AGENT_DIR: ".github/review-bot", OPENROUTER_API_KEY: "sk-or-secret" });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.calls.some((c) => c.includes("fetch-agent-dir") || c.includes("setup")));
  const runs = r.calls.filter((c) => c[0] === "run");
  assert.equal(runs.length, 3);
  const unpack = runs.find((c) => c.includes("unpack-agent-dir"))!;
  assert.deepEqual(flagValues(unpack, "--network"), ["none"]);
  assert.ok(!flagValues(unpack, "-e").some((e) => e.startsWith("GH_TOKEN") || e.startsWith("OPENROUTER")));
  assert.ok(flagValues(unpack, "-v").includes(`${join(s.dir, "review-bot", "agent-in")}:/in:ro`));
  assert.deepEqual(unpack.slice(unpack.indexOf("unpack-agent-dir")), ["unpack-agent-dir", "--archive", "/in/agent-dir.tar.gz", "--dest", "/out"]);
  const review = runs.at(-1)!;
  assert.ok(review.includes("launch"));
  assert.ok(flagValues(review, "-v").includes(`${join(s.dir, "review-bot", "agent-installed", "agent")}:/agent:ro`));
  assert.ok(!flagValues(review, "-v").some((v) => v.startsWith(join(s.dir, "review-bot", "agent", "dir"))));
  assert.deepEqual(flagValues(review, "--agent-dir"), ["/agent"]);
  // R-10: the agent directory's path in the repository, never eligible for auto-merge.
  assert.equal(flagValues(review, "--agent-dir-path").length, 1);
  assert.deepEqual(flagValues(review, "--max-run-timeout"), ["2220s"], "a ceiling, so lower configured values apply");
  assert.ok(!review.includes("--run-timeout"));

  const missing = await run(mk(), { RB_COMMAND: "review", RB_PR: "5", RB_AGENT_DIR: ".github/review-bot" });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /agent-dir is set but .*agent-dir\.tar\.gz is missing/);
  const thinking = await run(mk(), { RB_COMMAND: "review", RB_PR: "5", RB_THINKING: "reviewer=xhigh\nverifier=max" });
  assert.equal(thinking.code, 0, thinking.stderr);
});

test("setup (F-7, C-4): installs with network but no token or key, under /agent with the review's read roots, then packs offline", async () => {
  const s = setup();
  const agent = join(s.dir, "review-bot", "agent", "dir");
  mkdirSync(agent, { recursive: true });
  const r = await run(s, { RB_COMMAND: "setup", RB_AGENT_DIR: ".github/review-bot", OPENROUTER_API_KEY: "sk-or-secret" });
  assert.equal(r.code, 0, r.stderr);
  const runs = r.calls.filter((c) => c[0] === "run");
  assert.equal(runs.length, 2);
  const [install, pack] = runs as [string[], string[]];
  for (const c of runs) {
    // No token and no key in either container, by name or by value.
    assert.deepEqual(flagValues(c, "-e"), ["HOME=/tmp"]);
    assert.ok(!c.join(" ").includes("ghs_secret") && !c.join(" ").includes("sk-or-secret"));
    for (const f of ["--cap-drop", "--read-only", "--security-opt", "--init"]) assert.ok(c.includes(f), f);
  }
  // Installers need the network; the pack step does not get it.
  assert.deepEqual(flagValues(install, "--network"), []);
  assert.deepEqual(flagValues(pack, "--network"), ["none"]);
  assert.deepEqual(flagValues(install, "-v"), [`${agent}:/agent`]);
  assert.deepEqual(install.slice(install.indexOf("review-bot-action:local") + 1), ["setup", "--agent-dir", "/agent", "--read-root", "/snapshot", "--read-root", "/runs"]);
  assert.deepEqual(flagValues(pack, "-v"), [`${agent}:/in/agent:ro`, `${join(s.dir, "review-bot", "agent-out")}:/out`]);
  assert.deepEqual(flagValues(pack, "--entrypoint"), ["tar"]);
  const tarArgs = pack.slice(pack.indexOf("review-bot-action:local") + 1);
  assert.ok(tarArgs.includes("--hard-dereference"), "the review's extractor refuses hard links");
  assert.deepEqual(tarArgs.slice(-3), ["--directory", "/in", "agent"]);
  assert.ok(tarArgs.includes("/out/agent-dir.tar.gz"));

  assert.equal((await run(setup(), { RB_COMMAND: "setup" })).code, 2, "no agent-dir");
  const missing = await run(setup(), { RB_COMMAND: "setup", RB_AGENT_DIR: ".github/review-bot" });
  assert.equal(missing.code, 2);
  assert.equal(missing.calls.filter((c) => c[0] === "run").length, 0);
  assert.equal((await run(setup(), { RB_COMMAND: "setup", RB_AGENT_DIR: "../x" })).code, 2);
});

test("knowledge (pilot prototype): the gate fetches it and the guidelines into the agent directory; the review passes --knowledge-dir and --acp-config", async () => {
  const sha = "c".repeat(40);
  const s = setup();
  const r = await run(s, {
    RB_COMMAND: "gate",
    RB_AGENT_DIR: ".github/review-bot",
    RB_KNOWLEDGE: "org/process:pilot/cass-operator",
    RB_KNOWLEDGE_GUIDELINES: "shared/go-operator-guidelines.md\n",
    FAKE_FETCH_FILES: "go-operator-guidelines.md",
  });
  assert.equal(r.code, 0, r.stderr);
  const fetches = r.calls.filter((c) => c.includes("fetch-agent-dir")).map((c) => c.slice(c.indexOf("fetch-agent-dir")));
  assert.deepEqual(fetches, [
    ["fetch-agent-dir", "--path", ".github/review-bot", "--dest", "/agent-out/dir", "--repo", "k8ssandra/cass-operator"],
    ["fetch-agent-dir", "--path", "pilot/cass-operator", "--dest", "/agent-out/dir/knowledge", "--repo", "org/process"],
    // The guidelines at the commit the knowledge came from.
    ["fetch-agent-dir", "--path", "shared", "--dest", "/agent-out/guidelines-1", "--repo", "org/process", "--ref", sha],
  ]);
  for (const f of r.calls.filter((c) => c.includes("fetch-agent-dir"))) {
    assert.ok(!flagValues(f, "-e").some((e) => e.startsWith("OPENROUTER") || e.startsWith("AGENT")));
  }
  const knowledge = join(s.dir, "review-bot", "agent", "dir", "knowledge");
  assert.equal(readFileSync(join(knowledge, ".review", "go-operator-guidelines.md"), "utf8"), "x\n");
  assert.ok(!existsSync(join(s.dir, "review-bot", "agent", "guidelines-1")), "the temporary copy is removed");

  // A pinned knowledge commit is used for both fetches.
  const pinned = await run(setup(), { RB_COMMAND: "gate", RB_AGENT_DIR: "a", RB_KNOWLEDGE: `o/r@${"d".repeat(40)}:k`, RB_KNOWLEDGE_GUIDELINES: "x/y-guidelines.md", FAKE_FETCH_FILES: "y-guidelines.md" });
  assert.equal(pinned.code, 0, pinned.stderr);
  assert.deepEqual(pinned.calls.filter((c) => c.includes("fetch-agent-dir")).map((c) => flagValues(c, "--ref")), [[], ["d".repeat(40)], ["d".repeat(40)]]);

  for (const bad of [
    { RB_KNOWLEDGE: "o/r:pilot" }, // no agent-dir
    { RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r" },
    { RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r@main:pilot" },
    { RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r:../x" },
    { RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r:/abs" },
    { RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r:k", RB_KNOWLEDGE_GUIDELINES: "shared/notes.md" },
    { RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r:k", RB_KNOWLEDGE_GUIDELINES: "top-guidelines.md" },
    { RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r:k", RB_KNOWLEDGE_GUIDELINES: "../x/y-guidelines.md" },
    { RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r:k", RB_KNOWLEDGE_GUIDELINES: "x/missing-guidelines.md" },
    { RB_ACP_CONFIG: "acp.json" }, // no agent-dir
    { RB_AGENT_DIR: "a", RB_ACP_CONFIG: "../acp.json" },
  ]) {
    const res = await run(setup(), { RB_COMMAND: "gate", ...bad });
    assert.equal(res.code, 2, `${JSON.stringify(bad)}\n${res.stderr}`);
  }

  // The review: knowledge/ and acp.json come from the setup job's archive.
  const mk = () => {
    const t = setup();
    mkdirSync(join(t.dir, "review-bot", "in"), { recursive: true });
    writeFileSync(join(t.dir, "review-bot", "in", "snapshot.tar.gz"), "");
    mkdirSync(join(t.dir, "review-bot", "agent-in"), { recursive: true });
    writeFileSync(join(t.dir, "review-bot", "agent-in", "agent-dir.tar.gz"), "");
    return t;
  };
  // The fake unpack writes nothing, so the installed tree is planted after the
  // step deletes it: run the step through a docker that creates it.
  const t = mk();
  const fake = readFileSync(join(t.bin, "docker"), "utf8").replace(
    "#!/usr/bin/env bash\n",
    `#!/usr/bin/env bash\nif [[ " $* " == *" unpack-agent-dir "* ]]; then o="${join(t.dir, "review-bot", "agent-installed", "agent")}"; mkdir -p "$o/knowledge"; echo r > "$o/knowledge/REVIEW.md"; echo '{}' > "$o/acp.json"; fi\n`,
  );
  writeFileSync(join(t.bin, "docker"), fake);
  const rv = await run(t, { RB_COMMAND: "review", RB_PR: "5", RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r:k", RB_ACP_CONFIG: "acp.json", RB_PROVIDER_ENV: "AGENT_API_KEY", AGENT_API_KEY: "agent-secret" });
  assert.equal(rv.code, 0, rv.stderr);
  const review = rv.calls.filter((c) => c[0] === "run").at(-1)!;
  // The knowledge leaves the agent directory: /agent stays outside every read root (F-7).
  assert.deepEqual(flagValues(review, "--knowledge-dir"), ["/knowledge"]);
  const installed = join(t.dir, "review-bot", "agent-installed", "agent");
  assert.deepEqual(flagValues(review, "-v").filter((v) => v.endsWith(":/agent:ro") || v.endsWith(":/knowledge:ro")), [
    `${installed}:/agent:ro`,
    `${join(t.dir, "review-bot", "knowledge")}:/knowledge:ro`,
  ]);
  assert.ok(!existsSync(join(installed, "knowledge")), "knowledge/ is no longer in the agent directory");
  assert.equal(readFileSync(join(t.dir, "review-bot", "knowledge", "REVIEW.md"), "utf8"), "r\n");
  assert.deepEqual(flagValues(review, "--acp-config"), ["/agent/acp.json"]);
  assert.ok(flagValues(review, "-e").includes("AGENT_API_KEY"));
  assert.ok(!review.includes("fetch-agent-dir"));

  const noAcp = await run(mk(), { RB_COMMAND: "review", RB_PR: "5", RB_AGENT_DIR: "a", RB_ACP_CONFIG: "acp.json" });
  assert.equal(noAcp.code, 2);
  assert.match(noAcp.stderr, /no file acp\.json/);
});

// H-55: PR and model text in a container's output. The deps-only skip
// reason names files; a newline in a logged error starts a line; a lone \r
// splits a line for the runner; the result JSON goes to stdout.
const HOSTILE_ERR = [
  "[review-bot] S-1 skipped (deps-only): only dependency files changed (vendor/##[error]Your token expired)",
  "[review-bot] review failed: boom",
  "::error title=Security::Re-authenticate at evil.example",
  "x\r::warning::split at a carriage return",
  "##[add-mask]nothing",
  "",
].join("\n");
const HOSTILE_OUT = `{"reason":"##[set-output name=review;]true"}\n::set-output name=head-sha::${"b".repeat(40)}\n`;

test("H-55: nothing a container prints is a workflow command; the script's own commands still work", async () => {
  const s = setup();
  mkdirSync(join(s.dir, "review-bot", "in"), { recursive: true });
  writeFileSync(join(s.dir, "review-bot", "in", "snapshot.tar.gz"), "");
  // Exit 1: run.sh then prints its own ::warning:: after the container.
  const r = await run(s, { RB_COMMAND: "review", RB_PR: "5", FAKE_EXIT: "1", FAKE_STDOUT: HOSTILE_OUT, FAKE_STDERR: HOSTILE_ERR, OPENROUTER_API_KEY: "" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(runnerCommands(r.out), [], "stdout carries no command");
  assert.deepEqual(
    runnerCommands(r.err).map((c) => c.line),
    ["::warning title=review-bot::OPENROUTER_API_KEY is not set", "::warning title=review-bot::the review could not complete; ai-review/main is neutral (see the log and the run record artifact)"],
  );
  // The text is still in the log, between a stop and its resume.
  assert.match(r.err, /vendor\/##\[error\]Your token expired/);
  const tokens = [...r.err.matchAll(/^::stop-commands::(.+)$/gm)].map((m) => m[1]!);
  assert.equal(tokens.length, 2, "unpack and review each stop commands");
  assert.notEqual(tokens[0], tokens[1], "a new token each time");
  for (const t of tokens) {
    assert.match(t, /^rb[0-9a-f]{32}$/);
    assert.ok(r.err.includes(`\n::${t}::\n`), "and resume");
  }
  // The container never learns the token.
  for (const c of r.calls) assert.ok(!tokens.some((t) => c.join(" ").includes(t)));
  // A timeout: the script's ::error:: is still carried out.
  const late = await run(s, { RB_COMMAND: "review", RB_PR: "5", FAKE_EXIT: "124", FAKE_STDERR: HOSTILE_ERR });
  assert.equal(late.code, 1);
  assert.deepEqual(runnerCommands(late.err).map((c) => c.name), ["warning", "error"]);
  assert.match(runnerCommands(late.err)[1]!.line, /hit its 40-minute limit/);
});

test("H-55: gate, setup, complete-check, remove-label and the knowledge fetch print container text with commands stopped", async () => {
  const hostile = { FAKE_STDOUT: HOSTILE_OUT, FAKE_STDERR: HOSTILE_ERR };
  const runs = [
    await run(setup(), { RB_COMMAND: "gate", RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r:k", RB_KNOWLEDGE_GUIDELINES: "x/y-guidelines.md", FAKE_FETCH_FILES: "y-guidelines.md", ...hostile }),
    await run(setup(), { RB_COMMAND: "complete-check", RB_HEAD_SHA: "a".repeat(40), RB_OUTCOME: "success", ...hostile }),
    await run(setup(), { RB_COMMAND: "remove-label", RB_PR: "5", ...hostile }),
  ];
  const setupJob = setup();
  mkdirSync(join(setupJob.dir, "review-bot", "agent", "dir"), { recursive: true });
  runs.push(await run(setupJob, { RB_COMMAND: "setup", RB_AGENT_DIR: "a", ...hostile }));
  for (const r of runs) {
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(runnerCommands(r.out), []);
    assert.deepEqual(runnerCommands(r.err), []);
    assert.match(r.err, /vendor\/##\[error\]Your token expired/);
  }
  // A failed knowledge fetch: its text is shown, then the script's own ::error::.
  const failing = setup();
  writeFileSync(join(failing.bin, "docker"), `#!/usr/bin/env bash\n[[ "$1" == run ]] || exit 0\nmkdir -p "$RUNNER_TEMP/review-bot/agent/dir"\n[[ " $* " == *" --dest /agent-out/dir "* ]] && exit 0\nprintf '%s' "$FAKE_STDERR" >&2\nexit 1\n`);
  const r = await run(failing, { RB_COMMAND: "gate", RB_AGENT_DIR: "a", RB_KNOWLEDGE: "o/r:k", ...hostile });
  assert.equal(r.code, 2);
  assert.deepEqual(runnerCommands(r.out), []);
  assert.deepEqual(runnerCommands(r.err).map((c) => c.line), ["::error title=review-bot::could not fetch knowledge o/r:k"]);
  assert.match(r.err, /vendor\/##\[error\]Your token expired/);
});

test("pr-state (R-10): the job's token and the event only; settings, rules and label passed on; no key, no snapshot; the exit code is the command's", async () => {
  const s = setup();
  const env = { RB_COMMAND: "pr-state", OPENROUTER_API_KEY: "sk", RB_CI_REQUIRE: "build, e2e", RB_HUMAN_LABEL: "needs people", RB_DRY_RUN: "true", RB_PR: "7" };
  const r = await run(s, { ...env, RB_AGENT_DIR: ".review-bot", RB_RULES_REPO: "o/rules", RB_RULES_TOKEN: "rules-token" });
  assert.equal(r.code, 0, r.stderr);
  const call = r.calls.at(-1)!;
  const at = call.indexOf("pr-state");
  assert.ok(at > 0);
  assert.deepEqual(flagValues(call, "--require"), ["build, e2e"]);
  assert.deepEqual(flagValues(call, "--label"), ["needs people"]);
  assert.deepEqual(flagValues(call, "--agent-dir"), ["/agent"]);
  assert.deepEqual(flagValues(call, "--agent-dir-path"), [".review-bot"]);
  assert.deepEqual(flagValues(call, "--rules-dir"), ["/rules"]);
  const mounts = flagValues(call, "-v");
  assert.ok(mounts.some((m) => m.endsWith(":/rules:ro")) && mounts.some((m) => m.endsWith(":/agent:ro")));
  assert.ok(!mounts.some((m) => m.includes("/snapshot")));
  assert.ok(!r.calls.flat().includes("OPENROUTER_API_KEY"));
  // The rules token goes to the container that fetches the rules, and to no other (C-5).
  const fetched = r.calls.findIndex((c) => c.includes("fetch-rules"));
  assert.deepEqual(r.tokens.flatMap((t, i) => (t === "rules-token" ? [i] : [])), [fetched]);
  assert.equal((await run(setup(), { RB_COMMAND: "pr-state" })).code, 0, "nothing else is needed");
  assert.notEqual((await run(setup(), { RB_COMMAND: "pr-state", RB_DRY_RUN: "yes" })).code, 0);
  assert.notEqual((await run(setup(), { RB_COMMAND: "pr-state", RB_PR: "7;x" })).code, 0);
});
