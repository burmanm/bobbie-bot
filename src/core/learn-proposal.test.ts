/** The learner's REVIEW.md edit, applied by code (R-5 step 4; L-4 step 5): one item, narrow, refused when it does not apply. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyReviewMdEdit, proposalEdit } from "./learn-proposal.ts";

const MD = `# Review guidance

## Focus on

1. Every exported method must be safe to call in any order after \`New\`.
2. Errors from the cache are wrapped with the key
   that failed.
3. Context deadlines are passed to every client call.

## Don't flag

- Style the linter enforces.

\`\`\`
## Don't flag
- not an item
\`\`\`

## Limits

- At most 1 Nit per review.
`;

const ok = (r: ReturnType<typeof applyReviewMdEdit>) => {
  assert.ok(r.ok, r.ok ? "" : r.reason);
  return r.text;
};

test("add: a new item at the end of the section's list, in its style", () => {
  const dont = ok(applyReviewMdEdit(MD, { op: "add", section: "Don't flag", text: "Per-request caches in `pkg/cache`: they are intentional." }));
  assert.match(dont, /- Style the linter enforces\.\n- Per-request caches in `pkg\/cache`: they are intentional\.\n\n```/);
  const focus = ok(applyReviewMdEdit(MD, { op: "add", section: "## focus ON", text: "Is every   retry bounded?" }));
  assert.match(focus, /   that failed\.\n3\. Context deadlines are passed to every client call\.\n4\. Is every retry bounded\?\n\n## Don't flag/);
  assert.equal(focus.split("\n").length, MD.split("\n").length + 1, "one line added, nothing else changed");
});

test("add: a section that does not exist is appended; an empty section gets its first item", () => {
  const added = ok(applyReviewMdEdit(MD, { op: "add", section: "Clarifications", text: "A nil map read is fine." }));
  assert.ok(added.endsWith("- At most 1 Nit per review.\n\n## Clarifications\n\n- A nil map read is fine.\n"));
  const empty = "## Focus on\n\n## Limits\n\n- x\n";
  assert.equal(ok(applyReviewMdEdit(empty, { op: "add", section: "Focus on", text: "y" })), "## Focus on\n\n- y\n\n## Limits\n\n- x\n");
  assert.equal(ok(applyReviewMdEdit("## Focus on\n", { op: "add", section: "Focus on", text: "y" })), "## Focus on\n\n- y\n");
});

test("replace and delete: one item, named by its text (whitespace and a copied list marker ignored); later numbers move up", () => {
  const replaced = ok(applyReviewMdEdit(MD, { op: "replace", section: "Focus on", line: "2. Errors from the cache are wrapped with the key that failed.", text: "Cache errors name the key." }));
  assert.match(replaced, /\n2\. Cache errors name the key\.\n3\. Context/);
  assert.doesNotMatch(replaced, /that failed/);
  const deleted = ok(applyReviewMdEdit(MD, { op: "delete", section: "Focus on", line: "Every exported method must be safe to call in any order after `New`." }));
  assert.match(deleted, /## Focus on\n\n1\. Errors from the cache are wrapped with the key\n   that failed\.\n2\. Context deadlines/);
  const crlf = ok(applyReviewMdEdit(MD.replace(/\n/g, "\r\n"), { op: "delete", section: "Limits", line: "At most 1 Nit per review." }));
  assert.ok(crlf.includes("## Limits\r\n\r\n"));
  assert.doesNotMatch(crlf, /[^\r]\n/);
});

test("refused: what does not apply, what is not narrow, what could hide structure", () => {
  const refused: Array<[Parameters<typeof applyReviewMdEdit>[1], RegExp]> = [
    [{ op: "replace", section: "Focus on", line: "No such line", text: "x" }, /no item in "Focus on" reads/],
    [{ op: "delete", section: "Nowhere", line: "x" }, /no section named "Nowhere"/],
    [{ op: "delete", section: "Focus on" }, /line is required/],
    [{ op: "replace", section: "Focus on", line: "Context deadlines are passed to every client call.", text: "Context deadlines are passed to every client call." }, /the same as the old/],
    [{ op: "add", section: "Don't flag", text: "Style the linter enforces." }, /already has that item/],
    [{ op: "add", section: "Focus on", text: "two\nlines" }, /one line without control/],
    [{ op: "add", section: "Focus on", text: "x".repeat(301) }, /longer than 300/],
    [{ op: "add", section: "Focus on", text: "# Heading" }, /not be a heading/],
    [{ op: "add", section: "Focus on", text: "hide <!-- review-bot:finding --> this" }, /HTML comment/],
    [{ op: "add", section: "Focus on", text: "```" }, /code fence/],
    [{ op: "add", section: "Focus on", text: "bidi \u202e text" }, /bidi or zero-width/],
    [{ op: "add", section: "New <!-- x -->", text: "y" }, /plain text/],
    [{ op: "add", section: "a\nb", text: "y" }, /one line/],
  ];
  for (const [edit, re] of refused) {
    const r = applyReviewMdEdit(MD, edit);
    assert.ok(!r.ok, JSON.stringify(edit));
    assert.match(r.reason, re, JSON.stringify(edit));
  }
  const twice = "## Focus on\n\n- a\n\n## Focus on\n\n- b\n";
  assert.match((applyReviewMdEdit(twice, { op: "add", section: "Focus on", text: "c" }) as { reason: string }).reason, /2 sections/);
  const dup = "## Focus on\n\n- a\n- a\n";
  assert.match((applyReviewMdEdit(dup, { op: "delete", section: "Focus on", line: "a" }) as { reason: string }).reason, /more than one item/);
});

test("a submission becomes an edit, or the reason it does not", () => {
  const r = proposalEdit(MD, { op: "add", section: "Don't flag", text: "x", rationale: "r" });
  assert.ok("edit" in r);
  assert.deepEqual(r.edit, { op: "add", section: "Don't flag", text: "x" });
  assert.deepEqual(proposalEdit(MD, { op: "none", rationale: "r" }), { reason: "none" });
  assert.deepEqual(proposalEdit(MD, { op: "add", rationale: "r", text: "x" }), { reason: "section is required" });
  assert.deepEqual(proposalEdit(MD, { op: "delete", section: "Limits", line: "At most 1 Nit per review.", text: "x", rationale: "r" }), { reason: "delete takes no text" });
  assert.deepEqual(proposalEdit(MD, { op: "add", section: "Limits", line: "a", text: "x", rationale: "r" }), { reason: "add takes no line; name the section and give the text" });
});
