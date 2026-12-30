/**
 * Structural checks of the reference workflow and the action (C-2 to C-5,
 * C-3a, S-8, S-9). Not a substitute for actionlint; these pin down the
 * security properties so a later edit cannot drop one silently.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parse } from "yaml";
import { SAVED_SCRIPTS_FILE } from "../core/saved-scripts.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

interface Step {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  "timeout-minutes"?: unknown;
}
interface Job {
  if?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  "timeout-minutes"?: unknown;
  steps: Step[];
}
interface Workflow {
  on: Record<string, { types?: string[]; workflows?: string[]; inputs?: Record<string, { required?: boolean; type?: string }> } | null | Array<{ cron: string }>> & {
    pull_request_target: { types: string[] };
    workflow_dispatch: { inputs: Record<string, { required?: boolean; type?: string }> };
    workflow_run: { types: string[]; workflows: string[] };
    schedule: Array<{ cron: string }>;
  };
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean | string };
  jobs: Record<string, Job>;
}

const wfText = read("workflows/review-bot.yml");
const wf = parse(wfText) as Workflow;
const action = parse(read("action/action.yml")) as { inputs: Record<string, unknown>; runs: { using: string; steps: Step[] } };
const ACTION = /^REVIEW_BOT_OWNER\/review-bot\/action@[0-9a-f]{40}$/;
const PINNED = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._/-]+)?@[0-9a-f]{40}$/;

const allSteps = (): Array<[string, Step]> => Object.entries(wf.jobs).flatMap(([j, job]) => job.steps.map((s) => [j, s] as [string, Step]));

test("triggers: pull_request_target with the C-2 actions, manual dispatch with a PR number, C-9 re-triggers", () => {
  assert.deepEqual(Object.keys(wf.on).sort(), ["pull_request_target", "schedule", "status", "workflow_dispatch", "workflow_run"]);
  assert.deepEqual(wf.on.pull_request_target.types, ["opened", "reopened", "ready_for_review", "synchronize", "labeled"]);
  assert.equal(wf.on.workflow_dispatch.inputs.pr?.required, true);
  assert.equal(wf.on.workflow_dispatch.inputs["ignore-ci"]?.type, "boolean");
  // C-9: workflow_run on completion, never on this workflow itself (no self-triggering chain).
  assert.deepEqual(wf.on.workflow_run.types, ["completed"]);
  assert.ok(wf.on.workflow_run.workflows.includes("!review-bot"));
  assert.match(wfText, /^name: review-bot$/m);
  assert.equal(wf.on.status, null);
  // Every 30 minutes (C-9 sweep).
  assert.deepEqual(wf.on.schedule.map((s) => s.cron), ["17,47 * * * *"]);
});

test("C-9: the gate skips pending statuses and CI runs that cannot be a PR head's; resume events need no PR in the payload", () => {
  const cond = wf.jobs.gate!.if!;
  assert.match(cond, /github\.event_name == 'status' && github\.event\.state != 'pending'/);
  assert.match(cond, /"pull_request", "pull_request_target", "push"\]'\), github\.event\.workflow_run\.event/);
  assert.match(cond, /github\.event_name == 'schedule'/);
  // Nothing from workflow_run / status payloads but the SHA is used anywhere in the file.
  for (const m of wfText.matchAll(/github\.event\.(workflow_run|sha|state|context|branches|commit)[\w.]*/g)) {
    assert.ok(["github.event.workflow_run.head_sha", "github.event.workflow_run.event", "github.event.sha", "github.event.state"].includes(m[0]), m[0]);
  }
  const gate = wf.jobs.gate!.steps.find((s) => s.id === "gate")!;
  for (const k of ["ci-require", "ci-on-failure", "ci-timeout", "ignore-ci"]) assert.ok(gate.with?.[k] !== undefined, k);
  const review = wf.jobs.review!.steps.find((s) => s.id === "review")!;
  assert.equal(review.with?.waiting, "${{ needs.gate.outputs.waiting }}");
});

test("no default token permissions; each job gets exactly its C-4 set", () => {
  assert.deepEqual(wf.permissions, {});
  assert.deepEqual(wf.jobs.gate!.permissions, { contents: "read", "pull-requests": "read", checks: "write", statuses: "read", actions: "read" });
  assert.deepEqual(wf.jobs["remove-label"]!.permissions, { "pull-requests": "write" });
  assert.deepEqual(wf.jobs.prepare!.permissions, { contents: "read" });
  assert.deepEqual(wf.jobs.review!.permissions, { "pull-requests": "write", checks: "write" });
  // F-7, C-4: the job that downloads packages gets no token permissions at all.
  assert.deepEqual(wf.jobs.setup!.permissions, {});
  assert.deepEqual(Object.keys(wf.jobs).sort(), ["gate", "prepare", "remove-label", "review", "setup"]);
});

test("concurrency per PR with cancel-in-progress (S-9); unrelated label events cancel nothing; C-9 events queue per SHA", () => {
  assert.equal(wf.concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request_target' || github.event_name == 'workflow_dispatch' }}");
  assert.match(wf.concurrency.group, /github\.event\.pull_request\.number \|\| inputs\.pr/);
  assert.match(wf.concurrency.group, /review-bot-ignored-\{0\}', github\.run_id/);
  assert.match(wf.concurrency.group, /review-bot-\{0\}-sha-\{1\}'.*github\.event\.workflow_run\.head_sha \|\| github\.event\.sha/s);
  assert.match(wf.concurrency.group, /review-bot-\{0\}-sweep/);
});

test("private repositories (C-4): history permissions are opt-in, never granted by default", () => {
  assert.match(wfText, /^      # contents: read\n      # issues: read$/m);
  const app = wf.jobs.review!.steps.find((s) => s.uses?.startsWith("actions/create-github-app-token@"))!;
  assert.equal(app.with?.["permission-contents"], "${{ vars.REVIEW_BOT_HISTORY_READ == 'true' && 'read' || '' }}");
  assert.equal(app.with?.["permission-issues"], "${{ vars.REVIEW_BOT_HISTORY_READ == 'true' && 'read' || '' }}");
  assert.equal(wf.jobs.review!.steps.find((s) => s.id === "review")!.with?.["no-history"], "${{ vars.REVIEW_BOT_NO_HISTORY }}");
});

test("every job and the review step have a time limit; the review step's comes from a variable", () => {
  for (const [name, job] of Object.entries(wf.jobs)) assert.ok(job["timeout-minutes"] !== undefined, name);
  const review = wf.jobs.review!.steps.find((s) => s.id === "review")!;
  assert.match(String(review["timeout-minutes"]), /vars\.REVIEW_BOT_TIMEOUT_MINUTES/);
  assert.equal(review.with?.["timeout-minutes"], "${{ vars.REVIEW_BOT_TIMEOUT_MINUTES || '40' }}");
});

test("every action is pinned by full commit SHA; nothing checks out code", () => {
  const uses = [...allSteps().map(([, s]) => s.uses), ...action.runs.steps.map((s) => s.uses)].filter((u): u is string => u !== undefined);
  assert.ok(uses.length > 0);
  for (const u of uses) {
    assert.ok(PINNED.test(u) || ACTION.test(u), `not pinned by SHA: ${u}`);
    assert.doesNotMatch(u, /actions\/checkout/);
  }
  assert.doesNotMatch(wfText, /actions\/checkout/);
});

test("no expression is interpolated into a shell script (script injection)", () => {
  for (const [job, s] of allSteps()) assert.ok(s.run === undefined || !s.run.includes("${{"), `${job}: ${s.name}`);
  for (const s of action.runs.steps) assert.ok(s.run === undefined || !s.run.includes("${{"), String(s.name));
});

test("secrets: only the review job has the model key; prepare and setup hold nothing", () => {
  const secretsIn = (job: Job) => JSON.stringify(job).match(/secrets\.[A-Z_]+/g) ?? [];
  for (const name of ["prepare", "setup"]) {
    assert.deepEqual(secretsIn(wf.jobs[name]!), [], name);
    assert.ok(!JSON.stringify(wf.jobs[name]).includes("steps.app"), name);
  }
  // setup gets no GitHub token either (F-7, C-4).
  assert.ok(!/token/i.test(JSON.stringify(wf.jobs.setup)));
  for (const name of ["gate", "remove-label"]) {
    assert.deepEqual([...new Set(secretsIn(wf.jobs[name]!))], ["secrets.REVIEW_BOT_APP_PRIVATE_KEY"], name);
  }
  assert.deepEqual([...new Set(secretsIn(wf.jobs.review!))].sort(), ["secrets.OPENROUTER_API_KEY", "secrets.REVIEW_BOT_APP_PRIVATE_KEY"]);
  // The model key reaches exactly one step.
  const withKey = allSteps().filter(([, s]) => JSON.stringify(s).includes("OPENROUTER_API_KEY"));
  assert.deepEqual(withKey.map(([j, s]) => `${j}/${s.id}`), ["review/review"]);
});

test("both identities (C-5): every token is the App token when configured, else GITHUB_TOKEN; same in all jobs", () => {
  for (const [job, s] of allSteps()) {
    if (!s.uses || !ACTION.test(s.uses)) continue;
    const token = s.with?.token;
    if (job === "prepare") assert.equal(token, "${{ github.token }}");
    else if (job === "setup") assert.equal(token, undefined);
    else assert.equal(token, "${{ steps.app.outputs.token || github.token }}", `${job}/${s.name}`);
  }
  for (const [job, s] of allSteps()) {
    if (!s.uses?.startsWith("actions/create-github-app-token@")) continue;
    // R-9: the rules repository's token is a second one in the gate, for the fetch alone.
    if (s.id === "rules-app") assert.equal(s.if, "vars.REVIEW_BOT_RULES_REPO != '' && vars.REVIEW_BOT_APP_ID != ''", job);
    else assert.equal(s.if, "vars.REVIEW_BOT_APP_ID != ''", job);
  }
});

test("central rules (R-9, C-5): the gate's rules token reads only the rules repository; the copy reaches the review job as its own artifact", () => {
  const gate = wf.jobs.gate!.steps;
  const appSteps = allSteps().filter(([, s]) => s.id === "rules-app");
  assert.deepEqual(appSteps.map(([j]) => j), ["gate"], "only the gate fetches the rules");
  const rulesApp = appSteps[0]![1];
  assert.deepEqual(rulesApp.with, {
    "app-id": "${{ vars.REVIEW_BOT_APP_ID }}",
    "private-key": "${{ secrets.REVIEW_BOT_APP_PRIVATE_KEY }}",
    owner: "${{ github.repository_owner }}",
    repositories: "${{ vars.REVIEW_BOT_RULES_REPO }}",
    "permission-contents": "read",
  });
  const gateStep = gate.find((s) => s.id === "gate")!;
  assert.ok(gate.indexOf(rulesApp) < gate.indexOf(gateStep));
  const repoExpr = "${{ vars.REVIEW_BOT_RULES_REPO != '' && format('{0}/{1}', github.repository_owner, vars.REVIEW_BOT_RULES_REPO) || '' }}";
  assert.equal(gateStep.with?.["rules-repo"], repoExpr);
  assert.equal(gateStep.with?.["rules-ref"], "${{ vars.REVIEW_BOT_RULES_REF }}");
  assert.equal(gateStep.with?.["rules-token"], "${{ steps.rules-app.outputs.token || github.token }}");
  // The rules token goes to the gate's fetch alone: no other step names it.
  const users = allSteps().filter(([, s]) => JSON.stringify(s.with ?? {}).includes("steps.rules-app"));
  assert.deepEqual(users.map(([j, s]) => `${j}/${s.id}`), ["gate/gate"]);
  // The gate job's own permissions are unchanged: the rules token is the App's, not GITHUB_TOKEN's.
  assert.deepEqual(wf.jobs.gate!.permissions, { contents: "read", "pull-requests": "read", checks: "write", statuses: "read", actions: "read" });

  const upload = gate.find((s) => s.with?.name === "review-bot-rules")!;
  assert.ok(upload.uses?.startsWith("actions/upload-artifact@"));
  assert.equal(upload.if, "vars.REVIEW_BOT_RULES_REPO != '' && steps.gate.outputs.review == 'true'");
  assert.match(String(upload.with?.path), /review-bot\/rules-out\/rules$/);
  assert.ok(gate.indexOf(upload) > gate.indexOf(gateStep));
  // Not through the setup job, where packages are installed.
  assert.ok(!wf.jobs.setup!.steps.some((s) => s.with?.name === "review-bot-rules"));

  const review = wf.jobs.review!.steps;
  const download = review.find((s) => s.with?.name === "review-bot-rules")!;
  assert.ok(download.uses?.startsWith("actions/download-artifact@"));
  assert.equal(download.if, "vars.REVIEW_BOT_RULES_REPO != ''");
  assert.match(String(download.with?.path), /review-bot\/rules-in$/);
  const reviewStep = review.find((s) => s.id === "review")!;
  assert.ok(review.indexOf(download) < review.indexOf(reviewStep));
  assert.equal(reviewStep.with?.["rules-repo"], repoExpr);
  assert.equal(reviewStep.with?.["rules-token"], undefined, "the review job holds no rules token");
  assert.equal(reviewStep.with?.["rules-ref"], undefined, "only the gate reads the rules repository");
});

test("S-8, S-9: the check is completed and the record uploaded on every exit path", () => {
  const steps = wf.jobs.review!.steps;
  const complete = steps.find((s) => s.with?.command === "complete-check")!;
  assert.equal(complete.if, "always()");
  assert.equal(complete.with?.outcome, "${{ steps.review.outcome }}");
  const record = steps.find((s) => String(s.with?.name ?? "").startsWith("review-bot-record-"))!;
  assert.equal(record.if, "always()");
  assert.match(String(record.with?.path), /runs\/\*\/\*\.json$/);
  // scripts.json sits next to 08-record.json in runs/run-<id>/, so the same glob uploads it (A-6, F-7).
  assert.match(SAVED_SCRIPTS_FILE, /^[^/]+\.json$/);
  assert.equal(wf.jobs.review!.if, "${{ !cancelled() && needs.gate.outputs.review == 'true' }}");
  assert.ok(steps.indexOf(complete) > steps.findIndex((s) => s.id === "review"));
  // A check the gate completes itself leaves a record too (R-2 exit).
  const gateSteps = wf.jobs.gate!.steps;
  const gateRecord = gateSteps.find((s) => String(s.with?.name ?? "").startsWith("review-bot-record-"))!;
  assert.equal(gateRecord.if, "always()");
  assert.match(String(gateRecord.with?.path), /gate-out\/records\/\*\.json$/);
  assert.equal(gateRecord.with?.["if-no-files-found"], "ignore");
  assert.ok(gateSteps.indexOf(gateRecord) > gateSteps.findIndex((s) => s.id === "gate"));
});

test("the action: composite, setup-go without cache, every with-input declared", () => {
  assert.equal(action.runs.using, "composite");
  const setupGo = action.runs.steps.find((s) => s.uses?.startsWith("actions/setup-go@"))!;
  assert.equal(setupGo.with?.cache, false);
  assert.equal(setupGo.if, "inputs.command == 'prepare'");
  const declared = new Set(Object.keys(action.inputs));
  for (const [job, s] of allSteps()) {
    if (!s.uses || !ACTION.test(s.uses)) continue;
    for (const k of Object.keys(s.with ?? {})) assert.ok(declared.has(k), `${job}: undeclared action input ${k}`);
  }
  for (const s of action.runs.steps) {
    for (const v of Object.values(s.env ?? {})) {
      const m = /inputs\.([a-z-]+)/.exec(v);
      if (m) assert.ok(declared.has(m[1]!), `env uses undeclared input ${m[1]}`);
    }
  }
});

test("the image: pinned base by digest, pinned checksummed tools, npm ci --ignore-scripts, PI_OFFLINE", () => {
  const docker = read("action/Dockerfile");
  const froms = [...docker.matchAll(/^FROM (\S+)/gm)].map((m) => m[1]!);
  assert.ok(froms.length > 0);
  for (const f of froms) assert.match(f, /^node:\d+\.\d+\.\d+-[a-z]+-slim@sha256:[0-9a-f]{64}$/);
  assert.doesNotMatch(docker, /^#\s*syntax=/m);
  const instructions = docker.replace(/^#.*$/gm, "");
  assert.doesNotMatch(instructions, /apt-get|curl|wget/);
  assert.match(docker, /npm ci --ignore-scripts/);
  assert.match(docker, /PI_OFFLINE=1/);
  // The real node by absolute path, so SIGTERM reaches review-bot launch (F-3, S-9).
  assert.match(docker, /^ENTRYPOINT \["\/usr\/local\/bin\/node", "\/opt\/review-bot\/src\/cli\/main\.ts"\]$/m);
  // git (F-7 setup): pinned .debs from snapshot.debian.org with SHA-256, installed by dpkg from a bind mount.
  assert.match(docker, /fetch-debs\.mjs \/build\/debs\.json/);
  assert.match(docker, /--mount=type=bind,from=tools,source=\/build\/debs,target=\/debs/);
  const debs = JSON.parse(read("action/debs.json")) as { snapshot: string; debs: Record<string, Array<{ name: string; version: string; url: string; sha256: string }>> };
  assert.deepEqual(Object.keys(debs.debs).sort(), ["arm64", "x64"]);
  for (const list of Object.values(debs.debs)) {
    assert.ok(list.some((d) => d.name === "git"));
    for (const d of list) {
      assert.match(d.sha256, /^[0-9a-f]{64}$/);
      assert.ok(d.url.startsWith(`https://snapshot.debian.org/archive/debian`) && d.url.includes(`/${debs.snapshot}/pool/`), d.url);
      assert.match(d.url, /\.deb$/);
    }
    assert.equal(new Set(list.map((d) => d.name)).size, list.length);
  }
  // The same package set on both architectures.
  assert.deepEqual(debs.debs.x64!.map((d) => d.name), debs.debs.arm64!.map((d) => d.name));
  const ignore = read("action/Dockerfile.dockerignore");
  for (const f of ["action/debs.json", "action/fetch-debs.mjs"]) assert.match(ignore, new RegExp(`^!${f.replace(".", "\\.")}$`, "m"));
  const tools = JSON.parse(read("action/tools.json")) as { tools: Array<{ name: string; version: string; assets: Record<string, { url: string; sha256: string; member: string }> }> };
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), ["fd", "gh", "rg"]);
  for (const t of tools.tools) {
    assert.deepEqual(Object.keys(t.assets).sort(), ["arm64", "x64"]);
    for (const a of Object.values(t.assets)) {
      assert.match(a.sha256, /^[0-9a-f]{64}$/);
      assert.match(a.url, /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/[^/]+\.tar\.gz$/);
      assert.ok(a.url.includes(t.version), `${t.name} url names the pinned version`);
      assert.ok(a.member.endsWith(`/${t.name}`));
    }
  }
});

test("shell scripts parse", () => {
  for (const f of ["action/prepare.sh", "action/run.sh", "action/update-debs.sh"]) execFileSync("bash", ["-n", join(ROOT, f)]);
});

test("the image publish workflow (C-4): manual, default branch only, pinned, provenance and attestation", () => {
  const text = read(".github/workflows/action-image.yml");
  const pub = parse(text) as { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, Job> };
  assert.deepEqual(Object.keys(pub.on), ["workflow_dispatch"]);
  assert.deepEqual(pub.permissions, {});
  const job = pub.jobs.publish!;
  assert.equal(job.if, "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
  assert.deepEqual(job.permissions, { contents: "read", packages: "write", "id-token": "write", attestations: "write" });
  for (const s of job.steps) {
    if (s.uses) assert.match(s.uses, PINNED, s.uses);
    assert.ok(s.run === undefined || !s.run.includes("${{"), String(s.name));
  }
  const build = job.steps.find((s) => s.uses?.startsWith("docker/build-push-action@"))!;
  assert.equal(build.with?.file, "action/Dockerfile");
  assert.equal(build.with?.provenance, "mode=max");
  assert.equal(build.with?.sbom, true);
  assert.equal(build.with?.["no-cache"], true);
  const attest = job.steps.find((s) => s.uses?.startsWith("actions/attest-build-provenance@"))!;
  assert.equal(attest.with?.["subject-digest"], "${{ steps.build.outputs.digest }}");
  assert.equal(job.steps.find((s) => s.uses?.startsWith("actions/checkout@"))!.with?.["persist-credentials"], false);
});

test("the agent directory (F-7, D-19): fetched by the gate, never from the PR, handed to the review job as an artifact", () => {
  const gate = wf.jobs.gate!.steps;
  const gateStep = gate.find((s) => s.id === "gate")!;
  assert.equal(gateStep.with?.["agent-dir"], "${{ vars.REVIEW_BOT_AGENT_DIR }}");
  assert.equal(gateStep.with?.["agent-dir-repo"], "${{ vars.REVIEW_BOT_AGENT_DIR_REPO }}");
  // Unset variables reach the action empty, so settings.json shows through.
  assert.equal(gateStep.with?.["auth-label"], "${{ vars.REVIEW_BOT_AUTH_LABEL }}");
  assert.equal(gateStep.with?.["auth-label-lifetime"], "${{ vars.REVIEW_BOT_AUTH_LABEL_LIFETIME }}");
  const upload = gate.find((s) => s.with?.name === "review-bot-agent-dir")!;
  assert.ok(gate.indexOf(upload) > gate.indexOf(gateStep));
  assert.match(String(upload.if), /vars\.REVIEW_BOT_AGENT_DIR != ''/);
  assert.match(String(upload.with?.path), /review-bot\/agent\/dir$/);

  // .npmrc is hidden, and upload-artifact skips hidden files by default.
  assert.equal(upload.with?.["include-hidden-files"], true);

  // The setup job installs its packages (F-7, C-4) and hands on an archive.
  const setupJob = wf.jobs.setup!;
  assert.equal(setupJob.needs, "gate");
  assert.equal(setupJob.if, "needs.gate.outputs.review == 'true' && vars.REVIEW_BOT_AGENT_DIR != ''");
  const fromGate = setupJob.steps.find((s) => s.with?.name === "review-bot-agent-dir")!;
  assert.ok(fromGate.uses?.startsWith("actions/download-artifact@"));
  assert.match(String(fromGate.with?.path), /review-bot\/agent\/dir$/);
  const install = setupJob.steps.find((s) => s.with?.command === "setup")!;
  assert.equal(install.with?.["agent-dir"], "${{ vars.REVIEW_BOT_AGENT_DIR }}");
  assert.deepEqual(Object.keys(install.with ?? {}).sort(), ["agent-dir", "command", "image"]);
  const handOn = setupJob.steps.find((s) => s.with?.name === "review-bot-agent-installed")!;
  assert.ok(handOn.uses?.startsWith("actions/upload-artifact@"));
  assert.match(String(handOn.with?.path), /review-bot\/agent-out\/agent-dir\.tar\.gz$/);
  assert.ok(setupJob.steps.indexOf(fromGate) < setupJob.steps.indexOf(install) && setupJob.steps.indexOf(install) < setupJob.steps.indexOf(handOn));

  // The review job takes the setup job's result, never the gate's copy, and downloads nothing else.
  assert.deepEqual(wf.jobs.review!.needs, ["gate", "prepare", "setup"]);
  const review = wf.jobs.review!.steps;
  assert.ok(!review.some((s) => s.with?.name === "review-bot-agent-dir"));
  const download = review.find((s) => s.with?.name === "review-bot-agent-installed")!;
  const reviewStep = review.find((s) => s.id === "review")!;
  assert.ok(download.uses?.startsWith("actions/download-artifact@"));
  assert.match(String(download.with?.path), /review-bot\/agent-in$/);
  assert.equal(download.if, "vars.REVIEW_BOT_AGENT_DIR != ''");
  assert.ok(review.indexOf(download) < review.indexOf(reviewStep));
  assert.equal(reviewStep.with?.["agent-dir"], "${{ vars.REVIEW_BOT_AGENT_DIR }}");
  assert.equal(reviewStep.with?.["agent-dir-repo"], undefined, "only the gate fetches");
  // The review job keeps its C-4 permissions: no contents read for this.
  assert.equal(wf.jobs.review!.permissions?.contents, undefined);
  assert.doesNotMatch(wfText, /actions\/checkout/);
});

// ---- the harvest workflow (A-7, O-2, L-8) ----------------------------------

const harvestText = read("workflows/review-bot-harvest.yml");
const harvestWf = parse(harvestText) as {
  on: Record<string, unknown> & { pull_request_target: { types: string[] }; schedule: Array<{ cron: string }> };
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job & { if?: string }>;
};

test("harvest: read-only token on the reviewed repository, scheduled, on PR close and by hand, with a kill switch", () => {
  assert.deepEqual(harvestWf.permissions, {});
  assert.deepEqual(Object.keys(harvestWf.jobs), ["harvest"]);
  const job = harvestWf.jobs.harvest!;
  assert.deepEqual(job.permissions, { actions: "read", "pull-requests": "read" });
  assert.ok(job["timeout-minutes"] !== undefined);
  assert.match(job.if!, /vars\.REVIEW_BOT_HARVEST != 'off'/);
  assert.deepEqual(Object.keys(harvestWf.on).sort(), ["pull_request_target", "schedule", "workflow_dispatch"]);
  assert.deepEqual(harvestWf.on.pull_request_target.types, ["closed"]);
  assert.equal(harvestWf.concurrency["cancel-in-progress"], false);
});

test("harvest: the container gets only GITHUB_TOKEN and the store directory; the reports token stays in checkout and push", () => {
  const steps = harvestWf.jobs.harvest!.steps;
  const h = steps.find((s) => s.id === "harvest")!;
  assert.match(h.uses!, ACTION);
  assert.equal(h.with?.command, "harvest");
  assert.equal(h.with?.token, "${{ github.token }}");
  assert.equal(h.with?.["store-dir"], "reports/review-bot");
  assert.ok(!JSON.stringify(h).includes("steps.reports"), "the reports token reaches the harvest step");
  const declared = new Set(Object.keys(action.inputs));
  for (const k of Object.keys(h.with ?? {})) assert.ok(declared.has(k), `undeclared action input ${k}`);

  const co = steps.find((s) => s.id === "checkout")!;
  assert.equal(co.with?.["persist-credentials"], false);
  assert.equal(co.with?.repository, "${{ github.repository_owner }}/${{ vars.REVIEW_BOT_REPORTS_REPO }}");
  assert.equal(co.with?.path, "reports");
  // Nothing of the PR is checked out.
  assert.doesNotMatch(harvestText, /pull_request\.head|github\.head_ref/);

  const app = steps.find((s) => s.id === "reports")!;
  assert.equal(app.with?.repositories, "${{ vars.REVIEW_BOT_REPORTS_REPO }}");
  assert.equal(app.with?.["permission-contents"], "write");
  assert.deepEqual(
    Object.keys(app.with ?? {}).filter((k) => k.startsWith("permission-")),
    ["permission-contents"],
  );
  const push = steps.at(-1)!;
  assert.equal(push.env?.REPORTS_TOKEN, "${{ steps.reports.outputs.token }}");
  assert.match(push.if!, /always\(\)/);
});

test("harvest: every action pinned by SHA; no expression in a script", () => {
  for (const s of harvestWf.jobs.harvest!.steps) {
    if (s.uses) assert.ok(PINNED.test(s.uses) || ACTION.test(s.uses), `not pinned by SHA: ${s.uses}`);
    assert.ok(s.run === undefined || !s.run.includes("${{"), String(s.name));
  }
  execFileSync("bash", ["-n"], { input: harvestWf.jobs.harvest!.steps.at(-1)!.run! });
});

// ---- the harvest from the reports repository (A-7, O-2, L-8) ---------------

const centralText = read("workflows/review-bot-reports-harvest.yml");
const centralWf = parse(centralText) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job & { if?: string }>;
};

test("central harvest: scheduled and by hand, never on a PR event; contents: write on the reports repository only; kill switch", () => {
  assert.deepEqual(centralWf.permissions, {});
  assert.deepEqual(Object.keys(centralWf.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(Object.keys(centralWf.jobs), ["harvest"]);
  const job = centralWf.jobs.harvest!;
  assert.deepEqual(job.permissions, { contents: "write" });
  assert.match(job.if!, /vars\.REVIEW_BOT_HARVEST != 'off'/);
  assert.ok(job["timeout-minutes"] !== undefined);
  assert.equal(centralWf.concurrency["cancel-in-progress"], false);
  // The same group as the per-repository harvest: one writer per reviewer.
  assert.equal(centralWf.concurrency.group, harvestWf.concurrency.group);
});

test("central harvest: the container gets a read-only App token for the listed repositories; GITHUB_TOKEN stays in checkout and push", () => {
  const steps = centralWf.jobs.harvest!.steps;
  const read = steps.find((s) => s.id === "read")!;
  assert.deepEqual(
    Object.fromEntries(Object.entries(read.with ?? {}).filter(([k]) => k.startsWith("permission-"))),
    { "permission-actions": "read", "permission-pull-requests": "read" },
  );
  assert.equal(read.with?.repositories, "${{ steps.list.outputs.names }}");
  assert.equal(read.with?.owner, "${{ github.repository_owner }}");

  const h = steps.find((s) => s.id === "harvest")!;
  assert.match(h.uses!, ACTION);
  assert.equal(h.with?.command, "harvest");
  assert.equal(h.with?.token, "${{ steps.read.outputs.token }}");
  assert.equal(h.with?.repos, "${{ steps.list.outputs.repos }}");
  assert.equal(h.with?.["store-dir"], "reports/review-bot");
  assert.doesNotMatch(JSON.stringify(h), /github\.token|secrets\./);
  const declared = new Set(Object.keys(action.inputs));
  for (const k of Object.keys(h.with ?? {})) assert.ok(declared.has(k), `undeclared action input ${k}`);

  const co = steps.find((s) => s.id === "checkout")!;
  assert.equal(co.with?.["persist-credentials"], false);
  assert.equal(co.with?.repository, undefined, "checks out the reports repository itself");
  const push = steps.at(-1)!;
  assert.equal(push.env?.REPORTS_TOKEN, "${{ github.token }}");
  assert.match(push.if!, /always\(\)/);
  assert.doesNotMatch(centralText, /pull_request/);
});

test("central harvest: every action pinned by SHA; scripts parse and carry no expression", () => {
  for (const s of centralWf.jobs.harvest!.steps) {
    if (s.uses) assert.ok(PINNED.test(s.uses) || ACTION.test(s.uses), `not pinned by SHA: ${s.uses}`);
    assert.ok(s.run === undefined || !s.run.includes("${{"), String(s.name));
    if (s.run !== undefined) execFileSync("bash", ["-n"], { input: s.run });
  }
});

test("central harvest: the repository list becomes owner/name for harvest and names for the App token; bad names fail", () => {
  const script = centralWf.jobs.harvest!.steps.find((s) => s.id === "list")!.run!;
  const dir = mkdtempSync(join(tmpdir(), "central-harvest-"));
  try {
    const out = join(dir, "out");
    const run = (names: string) =>
      execFileSync("bash", ["-c", script], { env: { PATH: process.env.PATH, NAMES: names, OWNER: "org", GITHUB_OUTPUT: out }, stdio: ["ignore", "pipe", "pipe"] });
    run("cass-operator, k8ssandra-operator\nmedusa-operator  ");
    assert.equal(readFileSync(out, "utf8"), "names=cass-operator,k8ssandra-operator,medusa-operator\nrepos=org/cass-operator org/k8ssandra-operator org/medusa-operator\n");
    for (const bad of ["", " , ", "other/repo", "a b;c"]) assert.throws(() => run(bad), JSON.stringify(bad));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the learn job (R-5; L-1, L-8, C-5) ---------------------------------------

const learnText = read("workflows/review-bot-learn.yml");
const learnWf = parse(learnText) as {
  on: Record<string, unknown>;
  permissions: Record<string, string>;
  concurrency: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job & { if?: string }>;
};

test("learn: weekly and by hand, never on a PR event; each job exactly its permissions; kill switch", () => {
  assert.deepEqual(learnWf.permissions, {});
  assert.deepEqual(Object.keys(learnWf.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.doesNotMatch(learnText, /pull_request/);
  assert.equal(learnWf.concurrency["cancel-in-progress"], false);
  assert.deepEqual(Object.keys(learnWf.jobs), ["report", "publish", "propose"]);
  assert.deepEqual(learnWf.jobs.report!.permissions, { contents: "write" });
  assert.deepEqual(learnWf.jobs.publish!.permissions, { issues: "write" });
  assert.deepEqual(learnWf.jobs.propose!.permissions, { contents: "read" });
  assert.match(learnWf.jobs.report!.if!, /vars\.REVIEW_BOT_LEARN != 'off'/);
  // L-8 "report-only start": PRs only when switched on, and the kill switch stops them too.
  assert.match(learnWf.jobs.propose!.if!, /vars\.REVIEW_BOT_LEARN != 'off' && vars\.REVIEW_BOT_LEARN_PRS == 'on'/);
  assert.equal(learnWf.jobs.publish!.needs, "report");
  for (const job of Object.values(learnWf.jobs)) assert.ok(job["timeout-minutes"] !== undefined);
});

test("learn report: the container gets a read-only App token (contents, issues) for the listed repositories; GITHUB_TOKEN stays in checkout and push", () => {
  const steps = learnWf.jobs.report!.steps;
  const tok = steps.find((s) => s.id === "read")!;
  assert.deepEqual(
    Object.fromEntries(Object.entries(tok.with ?? {}).filter(([k]) => k.startsWith("permission-"))),
    { "permission-contents": "read", "permission-issues": "read" },
  );
  assert.equal(tok.with?.repositories, "${{ steps.list.outputs.names }}");
  const l = steps.find((s) => s.id === "learn")!;
  assert.match(l.uses!, ACTION);
  assert.equal(l.with?.command, "learn");
  assert.equal(l.with?.token, "${{ steps.read.outputs.token }}");
  assert.equal(l.with?.["store-dir"], "reports/review-bot");
  assert.equal(l.with?.["rules-repo"], "${{ vars.REVIEW_BOT_RULES_REPO != '' && format('{0}/{1}', github.repository_owner, vars.REVIEW_BOT_RULES_REPO) || '' }}");
  assert.equal(l.with?.["rules-token"], undefined, "the learn report reads nothing from the rules repository");
  assert.doesNotMatch(JSON.stringify(l), /github\.token|secrets\./);
  const co = steps.find((s) => s.id === "checkout")!;
  assert.equal(co.with?.["persist-credentials"], false);
  assert.equal(co.with?.repository, undefined, "checks out the reports repository itself");
  assert.equal(steps.at(-1)!.env?.REPORTS_TOKEN, "${{ github.token }}");
  const declared = new Set(Object.keys(action.inputs));
  for (const s of [...steps, ...learnWf.jobs.publish!.steps, ...learnWf.jobs.propose!.steps]) for (const k of s.uses !== undefined && ACTION.test(s.uses) ? Object.keys(s.with ?? {}) : []) assert.ok(declared.has(k), `undeclared action input ${k}`);
});

test("learn publish: only GITHUB_TOKEN with issues: write, on this repository; no App token, no checkout, no secret", () => {
  const steps = learnWf.jobs.publish!.steps;
  assert.ok(!steps.some((s) => s.uses?.startsWith("actions/create-github-app-token@") || s.uses?.startsWith("actions/checkout@")));
  const p = steps.find((s) => s.id === "publish")!;
  assert.equal(p.with?.command, "learn-publish");
  assert.equal(p.with?.token, "${{ github.token }}");
  assert.equal(p.with?.repo, undefined, "the issue goes in this repository (the default)");
  assert.doesNotMatch(JSON.stringify(steps), /secrets\./);
});

test("learn: every action pinned by SHA; scripts parse and carry no expression; the repository list script is the central harvest's", () => {
  for (const job of Object.values(learnWf.jobs)) {
    for (const s of job.steps) {
      if (s.uses) assert.ok(PINNED.test(s.uses) || ACTION.test(s.uses), `not pinned by SHA: ${s.uses}`);
      assert.ok(s.run === undefined || !s.run.includes("${{"), String(s.name));
      if (s.run !== undefined) execFileSync("bash", ["-n"], { input: s.run });
    }
  }
  const list = (wf: typeof learnWf, job: string) => wf.jobs[job]!.steps.find((s) => s.id === "list")!.run!.replace(/harvest|learn from/g, "");
  assert.equal(list(learnWf, "report"), list(centralWf, "harvest"));
});

test("learn propose: the App token writes contents, pull requests and issues on the listed repositories only; no model key; the store read-only", () => {
  const steps = learnWf.jobs.propose!.steps;
  const tok = steps.find((s) => s.id === "write")!;
  assert.deepEqual(
    Object.fromEntries(Object.entries(tok.with ?? {}).filter(([k]) => k.startsWith("permission-"))),
    { "permission-contents": "write", "permission-pull-requests": "write", "permission-issues": "write" },
  );
  // R-9: the reviewed repositories, and the rules repository when REVIEW_BOT_RULES_REPO names one.
  assert.equal(tok.with?.repositories, "${{ steps.list.outputs.token-names }}");
  const p = steps.find((s) => s.id === "propose")!;
  assert.equal(p.with?.["rules-repo"], "${{ vars.REVIEW_BOT_RULES_REPO != '' && format('{0}/{1}', github.repository_owner, vars.REVIEW_BOT_RULES_REPO) || '' }}");
  assert.equal(p.with?.command, "learn-propose");
  assert.equal(p.with?.token, "${{ steps.write.outputs.token }}");
  assert.equal(p.with?.["store-dir"], "reports/review-bot");
  assert.equal(p.with?.["provider-env"], undefined);
  assert.doesNotMatch(JSON.stringify(steps), /OPENROUTER|API_KEY/);
  assert.equal(steps.find((s) => s.id === "checkout")!.with?.["persist-credentials"], false);
  // The report job's token stays read-only.
  assert.deepEqual(
    Object.keys(learnWf.jobs.report!.steps.find((s) => s.id === "read")!.with ?? {}).filter((k) => k.startsWith("permission-")).map((k) => learnWf.jobs.report!.steps.find((s) => s.id === "read")!.with![k]),
    ["read", "read"],
  );
  const list = (job: string) => learnWf.jobs[job]!.steps.find((s) => s.id === "list")!.run!;
  // The propose job's list adds only the rules repository to the token's names (R-9).
  const rulesLines = /# R-9: learn PRs[^\n]*\ntoken_names=[^\n]*\nif \[\[ -n "\$RULES" \]\]; then\n[^\n]*\n[^\n]*\nfi\necho "token-names=[^\n]*\n/;
  assert.match(list("propose"), rulesLines);
  assert.equal(list("propose").replace(rulesLines, ""), list("report"));
  assert.equal(learnWf.jobs.propose!.steps.find((s) => s.id === "list")!.env?.RULES, "${{ vars.REVIEW_BOT_RULES_REPO }}");
});

// ---- the review console (R-8; A-7, C-7, H-51) -------------------------------------

const consoleText = read("workflows/review-bot-console.yml");
const consoleWf = parse(consoleText) as {
  on: Record<string, unknown> & { workflow_run: { workflows: string[]; types: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, Job & { if?: string; environment?: { name: string } }>;
};
const PAGES_OPT_IN =
  "(vars.REVIEW_BOT_CONSOLE_PAGES == 'public' && github.event.repository.private == false) || (vars.REVIEW_BOT_CONSOLE_PAGES == 'private' && github.event.repository.private == true)";

test("console: after the harvest and by hand; the build reads only this repository, holds no secret or token, and keeps an artifact", () => {
  assert.deepEqual(consoleWf.permissions, {});
  assert.deepEqual(Object.keys(consoleWf.on).sort(), ["workflow_dispatch", "workflow_run"]);
  assert.deepEqual(consoleWf.on.workflow_run, { workflows: ["review-bot-harvest"], types: ["completed"] });
  assert.doesNotMatch(consoleText, /pull_request|secrets\.|github\.token/);
  for (const job of Object.values(consoleWf.jobs)) for (const s of job.steps) assert.equal(s.with?.token, undefined, String(s.name));
  assert.deepEqual(Object.keys(consoleWf.jobs), ["build", "pages"]);
  const build = consoleWf.jobs.build!;
  assert.deepEqual(build.permissions, { contents: "read" });
  assert.equal(build.if, "vars.REVIEW_BOT_CONSOLE != 'off'");
  const co = build.steps.find((s) => s.uses?.startsWith("actions/checkout@"))!;
  assert.equal(co.with?.["persist-credentials"], false);
  const step = build.steps.find((s) => s.with?.command === "console")!;
  assert.match(step.uses!, ACTION);
  assert.deepEqual(Object.keys(step.with ?? {}).sort(), ["command", "image", "name", "out-dir", "store-dir"]);
  const artifact = build.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"))!;
  assert.equal(artifact.if, undefined, "the artifact is always kept");
  assert.equal(artifact.with?.path, "console-out");
  for (const job of Object.values(consoleWf.jobs)) {
    for (const s of job.steps) {
      if (s.uses) assert.ok(PINNED.test(s.uses) || ACTION.test(s.uses), `not pinned by SHA: ${s.uses}`);
      assert.equal(s.run, undefined, "no shell step");
    }
  }
});

test("console: GitHub Pages only on opt-in, never a private repository's unless the owner says its Pages site is private (C-7); the Pages job can only deploy", () => {
  const norm = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  const upload = consoleWf.jobs.build!.steps.find((s) => s.uses?.startsWith("actions/upload-pages-artifact@"))!;
  assert.equal(norm(upload.if), PAGES_OPT_IN);
  const pages = consoleWf.jobs.pages!;
  assert.equal(norm(pages.if), PAGES_OPT_IN);
  assert.equal(pages.needs, "build");
  assert.deepEqual(pages.permissions, { pages: "write", "id-token": "write" });
  assert.equal(pages.environment?.name, "github-pages");
  assert.deepEqual(pages.steps.map((s) => s.uses?.split("@")[0]), ["actions/deploy-pages"]);
  // Unset, or anything else, publishes nothing: the condition names the two values only.
  assert.doesNotMatch(consoleText, /REVIEW_BOT_CONSOLE_PAGES != /);
});

// ---- the PR state workflow (R-10 step 5) ----------------------------------

const stateText = read("workflows/review-bot-state.yml");
const state = parse(stateText) as Workflow & { name: string };

test("state: off unless REVIEW_BOT_STATE is true; one job with exactly its permissions; no model key, no checkout", () => {
  assert.deepEqual(state.permissions, {});
  assert.deepEqual(Object.keys(state.jobs), ["state"]);
  const job = state.jobs.state!;
  assert.match(job.if!, /^vars\.REVIEW_BOT_STATE == 'true' && /);
  assert.deepEqual(job.permissions, { contents: "write", "pull-requests": "write", checks: "read", statuses: "read", actions: "read" });
  assert.deepEqual([...new Set([...stateText.matchAll(/secrets\.\w+/g)].map((m) => m[0]))], ["secrets.REVIEW_BOT_APP_PRIVATE_KEY"]);
  assert.ok(!stateText.includes("actions/checkout"));
  assert.ok(job.steps.every((s) => s.run === undefined), "no script at all");
  for (const s of job.steps) assert.ok(PINNED.test(s.uses!) || ACTION.test(s.uses!), s.uses);
  // The App's key mints a token that reads the rules repository, nothing more; the job itself acts as GITHUB_TOKEN.
  const app = job.steps.find((s) => s.id === "rules-app")!;
  assert.deepEqual(Object.entries(app.with!).filter(([k]) => k.startsWith("permission-")), [["permission-contents", "read"]]);
  const step = job.steps.at(-1)!;
  assert.match(step.uses!, ACTION);
  assert.equal(step.with!.command, "pr-state");
  assert.equal(step.with!.token, "${{ github.token }}");
  for (const k of Object.keys(step.with!)) assert.ok(k in action.inputs, k);
});

test("state: runs after CI and every reviewer, never after itself; its own label and pending statuses start nothing; nothing is cancelled", () => {
  assert.equal(state.name, "review-bot-state");
  assert.deepEqual(Object.keys(state.on).sort(), ["pull_request_target", "schedule", "status", "workflow_dispatch", "workflow_run"]);
  assert.ok(["synchronize", "converted_to_draft", "labeled", "unlabeled"].every((t) => state.on.pull_request_target.types.includes(t)));
  assert.deepEqual(state.on.workflow_run.workflows, ["**", "!review-bot-state", "!review-bot-harvest", "!review-bot-learn", "!review-bot-console"]);
  // And it does not start the review again.
  assert.ok(wf.on.workflow_run.workflows.includes("!review-bot-*"));
  assert.match(state.jobs.state!.if!, /github\.event\.state != 'pending'/);
  assert.match(state.jobs.state!.if!, /github\.event\.label\.name == \(vars\.REVIEW_BOT_HUMAN_LABEL \|\| 'review\/human'\)/);
  assert.equal(state.concurrency["cancel-in-progress"], false);
});
