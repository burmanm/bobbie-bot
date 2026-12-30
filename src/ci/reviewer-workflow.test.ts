/** A second reviewer's workflow (R-7 step 3): generated from the reference workflow, off by default. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { PER_REVIEWER_VARS, reviewerWorkflow, ReviewerWorkflowError } from "./reviewer-workflow.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const reference = readFileSync(join(ROOT, "workflows", "review-bot.yml"), "utf8");
const security = readFileSync(join(ROOT, "workflows", "review-bot-security.yml"), "utf8");

test("workflows/review-bot-security.yml is the generator's output on the reference workflow (regenerate it after editing review-bot.yml)", () => {
  assert.equal(security, reviewerWorkflow(reference, "security"));
});

test("the security workflow: its own name everywhere, off unless REVIEW_BOT_SECURITY is true, its own variables first", () => {
  const wf = parse(security) as { name: string; on: { workflow_run: { workflows: string[] } }; jobs: Record<string, { if?: string; steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }> };
  assert.equal(wf.name, "review-bot-security");
  assert.ok(!security.includes("vars.REVIEW_BOT_NAME"));
  assert.match(wf.jobs.gate!.if!, /^vars\.REVIEW_BOT_SECURITY == 'true' && \(\n[^]*\n\)$/);
  assert.ok(wf.on.workflow_run.workflows.includes("!review-bot-*"), "a reviewer's run never re-triggers another's gate");
  const names = Object.values(wf.jobs).flatMap((j) => (j.steps ?? []).filter((s) => s.uses?.includes("/review-bot/action@") === true).map((s) => s.with?.name)).filter((n) => n !== undefined);
  assert.ok(names.length >= 3);
  for (const n of names) assert.equal(n, "${{ 'security' }}", "the action runs as ai-review/security");
  assert.match(security, /name: review-bot-record-\$\{\{ 'security' \}\}-pr/, "records are named for the reviewer, so the harvest keeps them apart");
  for (const v of PER_REVIEWER_VARS) {
    if (reference.includes(`vars.REVIEW_BOT_${v}`)) assert.ok(security.includes(`(vars.REVIEW_BOT_SECURITY_${v} || vars.REVIEW_BOT_${v})`), v);
  }
  assert.ok(security.includes("vars.REVIEW_BOT_AGENT_DIR_REPO"), "a variable that only starts like one is left alone");
  assert.ok(!security.includes("REVIEW_BOT_SECURITY_AGENT_DIR_REPO"));
});

test("names: lower case, not main nor another workflow's", () => {
  for (const bad of ["main", "state", "Security", "../x", "", "a".repeat(40)]) assert.throws(() => reviewerWorkflow(reference, bad), ReviewerWorkflowError, bad);
  assert.throws(() => reviewerWorkflow("name: other\n", "security"), /no reviewer name/);
  assert.match(reviewerWorkflow(reference, "perf-pass"), /vars\.REVIEW_BOT_PERF_PASS == 'true'/);
});
