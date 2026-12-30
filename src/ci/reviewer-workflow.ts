/**
 * A second reviewer's workflow (R-7 step 3, RP layer 4): the reference
 * workflow with the reviewer's name fixed, so `ai-review/<name>` has its own
 * check run, concurrency group, records and store, and nothing else
 * differs. Generated, never edited: `workflows/review-bot-<name>.yml` is
 * this function's output on `workflows/review-bot.yml`, which a test keeps
 * true. Run `node src/ci/reviewer-workflow.ts security > workflows/review-bot-security.yml`.
 *
 * What the transform changes:
 *
 * - `vars.REVIEW_BOT_NAME || 'main'` becomes `'<name>'`;
 * - the workflow is called `review-bot-<name>`;
 * - the gate runs only when `REVIEW_BOT_<NAME>` is `true`, so the workflow
 *   is off by default even where the sync tool vendors it: no job runs and
 *   no check run is created;
 * - the variables a reviewer may want of its own (models, thinking,
 *   providers, agent directory, spend cap, job limit) read
 *   `REVIEW_BOT_<NAME>_<VAR>` first and fall back to the main reviewer's.
 *
 * What the reviewer looks for is not here: it is the repository's
 * `.review/reviewer-<name>.md` (knowledge.ts); without one the review is
 * skipped as not onboarded.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REVIEWER_NAME_RE = /^[a-z][a-z0-9-]{0,30}$/;

/** Variables a second reviewer reads as `REVIEW_BOT_<NAME>_<VAR>`, falling back to `REVIEW_BOT_<VAR>`. */
export const PER_REVIEWER_VARS = ["MODELS", "THINKING", "PROVIDERS", "AGENT_DIR", "MAX_COST_USD", "TIMEOUT_MINUTES"] as const;

/** Names of the bot's other workflows, `review-bot-<name>`: a reviewer of that name would replace one, or be left out of the PR state job's triggers. */
const RESERVED = ["main", "state", "harvest", "learn", "console"];

export class ReviewerWorkflowError extends Error {
  override name = "ReviewerWorkflowError";
}

function replaceCounted(text: string, re: RegExp, by: string | ((m: string) => string), what: string, min = 1): string {
  let n = 0;
  const out = text.replace(re, (m) => {
    n++;
    return typeof by === "string" ? by : by(m);
  });
  if (n < min) throw new ReviewerWorkflowError(`the reference workflow has no ${what}`);
  return out;
}

export function reviewerWorkflow(reference: string, name: string): string {
  if (!REVIEWER_NAME_RE.test(name) || RESERVED.includes(name)) throw new ReviewerWorkflowError(`invalid reviewer name: ${JSON.stringify(name)}`);
  const upper = name.toUpperCase().replace(/-/g, "_");
  const switchVar = `REVIEW_BOT_${upper}`;
  let t = reference;
  t = replaceCounted(t, /vars\.REVIEW_BOT_NAME \|\| 'main'/g, `'${name}'`, "reviewer name");
  if (/vars\.REVIEW_BOT_NAME\b/.test(t)) throw new ReviewerWorkflowError("the reference workflow reads REVIEW_BOT_NAME without the main default");
  t = replaceCounted(t, /^name: review-bot$/m, `name: review-bot-${name}`, "workflow name");
  for (const v of PER_REVIEWER_VARS) {
    t = replaceCounted(t, new RegExp(`vars\\.REVIEW_BOT_${v}(?![A-Z0-9_])`, "g"), `(vars.REVIEW_BOT_${upper}_${v} || vars.REVIEW_BOT_${v})`, `REVIEW_BOT_${v}`);
  }
  // The gate's condition, a folded scalar: the switch first.
  t = replaceCounted(
    t,
    /^( {2}gate:\n(?: {4}#[^\n]*\n)*) {4}if: >-\n((?: {6}[^\n]*\n)+)/m,
    (m) => {
      const [, head, body] = /^( {2}gate:\n(?: {4}#[^\n]*\n)*) {4}if: >-\n((?: {6}[^\n]*\n)+)$/.exec(m)!;
      const inner = body!.replace(/^ {6}/gm, "        ");
      return `${head}    if: >-\n      vars.${switchVar} == 'true'\n      && (\n${inner}      )\n`;
    },
    "gate condition",
  );
  const header = [
    `# GENERATED from workflows/review-bot.yml by src/ci/reviewer-workflow.ts: do not edit.`,
    `# A second reviewer, ai-review/${name} (R-7 step 3, RP layer 4), with its own`,
    `# check run, records and store. Off unless the variable ${switchVar} is "true".`,
    `# Its focus is the repository's .review/reviewer-${name}.md on the base branch;`,
    `# without it the review is skipped. These variables, when set, replace the`,
    `# main reviewer's of the same name for this reviewer:`,
    ...PER_REVIEWER_VARS.map((v) => `#   REVIEW_BOT_${upper}_${v}`),
    `# Harvest it with workflow .github/workflows/review-bot-${name}.yml and name ${name}.`,
    `#`,
  ].join("\n");
  return `${header}\n${t}`;
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const name = process.argv[2] ?? "";
  const reference = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "workflows", "review-bot.yml"), "utf8");
  process.stdout.write(reviewerWorkflow(reference, name));
}
