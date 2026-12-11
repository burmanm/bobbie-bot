# 03 — Review pipeline

One run reviews one PR head SHA. Stages S-1 to S-3 and S-6 to S-8 are
deterministic code. Only S-4 and S-5 call a model. The output contract is
set by the review process: see
[09-process-integration.md](09-process-integration.md#i-2--contract-the-bot-must-honour)
(cited below as *I-2 #n*).

| Stage | Model? | Output |
|---|---|---|
| [S-1 Intake](#s-1--intake) | no | PR snapshot, prior state, go/skip decision, check run opened |
| [S-2 Deterministic pass](#s-2--deterministic-pass) | no | File set, per-file patches |
| [S-3 Context](#s-3--context) | no | Shared context file |
| [S-4 Review](#s-4--review) | yes | Proposed findings, questions, needs-human notes |
| [S-5 Verify](#s-5--verify) | partly | Findings marked verified / unverified / refuted |
| [S-6 Reconcile](#s-6--reconcile) | no | What to post, which threads to answer |
| [S-7 Publish](#s-7--publish) | no | One review, thread replies, check run completed |
| [S-8 Record](#s-8--record) | no | Run record |

## S-0 — Run directory

Every stage reads its input from and writes its output to a run directory
(`<tmp>/run-<id>/NN-stage.json`, plus `patches/`, `context.md`). Any stage
can be re-run from the previous stage's file, the eval harness can inject
recorded inputs, and prompts never carry large blobs — models read files
with tools.

## S-1 — Intake

- Open the check run `ai-review/<name>` on the head SHA as *in progress*
  (I-2 #1). From here on every exit path completes it.
- Resolve PR metadata: base and head SHA, title, description (including the
  template sections *Intent*, *Intentional trade-offs*, *Risk*), linked
  issues, author, labels, and **all existing review comments** — humans',
  other bots', and this bot's.
- Authorization ([C-4](06-ci-and-security.md#c-4--fork-pull-requests-and-authorization)):
  automatic review only for maintainers' PRs; others need a maintainer's
  label. Not authorized → complete the check as *skipped* and stop.
- CI ([C-9](06-ci-and-security.md#c-9--waiting-for-ci)), when the
  repository requires it: the gate has already established that CI passed
  on this head SHA, or the run was dispatched with `--ignore-ci`. Intake
  records the CI wait for the run record.
- Source snapshots: the head tree and base tree arrive as **data** prepared
  by an unprivileged job. Knowledge is read from the base
  ([C-3](06-ci-and-security.md#c-3--trust-model)).
- Load prior bot state from GitHub: this bot's earlier comments, their
  fingerprints, and the last-reviewed SHA from hidden markers. A marker
  without a check-run record ([S-7](#s-7--publish)) is not state: it cannot
  skip or narrow a review.
- Scope: **full** (first run or base changed) or **incremental** (only
  `lastReviewedSha..head`, plus re-checking earlier open findings; I-2 #9).
  As built (R-4 step 1, `src/core/scope.ts`): "base changed" is read from
  the two diffs the run already has, with no merge-base call. The run is
  incremental only when every change since the last reviewed head is also a
  change of the PR's own diff: a file the PR's diff does not touch, or a
  line the commits since add that the PR's diff does not add, means the
  base was merged in. A revert to the base's content looks the same and
  also gives a full review; lines the base only removes are not seen
  ([Q-41](07-roadmap.md#open-questions)). A full round after the first says why in
  the summary's first line and in the record (`run.scopeReason`), also when
  the platform had no diff of the commits since (a force push).
- Skip conditions (configurable): draft, `deps`-labelled dependency-only
  PRs, opt-out label, `round-cap` label, repository has no `REVIEW.md`
  ([A-5](02-architecture.md#a-5--knowledge-sources)). A skip completes the
  check as *skipped* and writes a run record.

## S-2 — Deterministic pass

- **Skip paths.** Binary files are always skipped. Everything else comes
  from the repository: glob entries under the "Skip these paths" heading of
  `REVIEW.md` are parsed mechanically. An entry with a qualifier in prose
  ("unless the PR's purpose is test data") is not hard-filtered; it is left
  to the reviewer, which reads `REVIEW.md` anyway. Each exclusion is
  recorded with its reason.
- **Split the diff** into one patch file per changed file under `patches/`.
- **No checks are run here.** Lint and deterministic checks are the
  repository CI's job (RP §3.1). The bot does not duplicate or host them.
- **Read-only inputs from CI, when present:** output of the `needs-human`
  detector (RP T17) so the reviewer does not have to rediscover it. Absent
  that, the reviewer notes these itself (S-4), marked temporary.

## S-3 — Context

Write one `context.md` shared by every model step:

- PR intent and stated trade-offs, delimited as untrusted data.
- Change map: file list with sizes and patch file paths.
- Knowledge, verbatim from the base branch: `AGENTS.md`, the applicable
  `REVIEW.md` file(s), vendored shared guidelines.
- Existing comments on the PR from anyone, so nothing is repeated.
- For incremental runs: earlier findings with thread state and replies.

No codebase index, embedding store or dependency graph in the first phases;
the reviewer has the source snapshot and search tools.

## S-4 — Review

**Tools available to the reviewer by default** (the operator can change a
role's set, [F-7](01-foundation-pi.md#f-7--configuration-follows-pi)):
read file, list, grep/find over the head snapshot, the base snapshot, and the Go module cache (read-only);
read-only history queries served by the orchestrator through the GitHub API
(log, blame, commit diff — there is no `.git` to run commands in); a
read-only issue search scoped to the repository (for I-2 #4) — on private
repositories these two need extra read permissions or are switched off
([C-4](06-ci-and-security.md#c-4--fork-pull-requests-and-authorization));
and three typed output tools:

- `report_finding` — [A-3](02-architecture.md#a-3--finding).
- `ask_question` — for stated trade-offs that may lead to a failure
  (I-2 #6), and for environment-dependent impact that cannot be shown.
- `note_needs_human` — `{what, locations[], explainedInDescription}`
  (I-2 #5).

The session's working directory is an empty one the bot owns; the read
tools resolve relative paths against head. Their path arguments are confined
to those roots by our guard, after symlink resolution, also when another
tool calls them; pi does not do this itself
([C-3](06-ci-and-security.md#c-3--trust-model)). The search tools ignore
any `.gitignore`, `.ignore` or similar file in the snapshot: pi's own
`find` and `grep` honour them, so the bot replaces or wraps those tools. A
PR must not be able to hide a file from the reviewer, and a PR's change to
such a file is itself reviewed.

By default no write, no network, no shell, no execution of code from the PR
(a codemode script, where enabled, runs sandboxed and reaches only the role's
tools). Consequently the reviewer cannot run tests or probes; anything it
would have needed to run is listed under "Not run" in the summary
([I-5](09-process-integration.md#i-5--gaps-this-exposes-in-review-process-to-raise-there)).

**Method** (a skill shipped with the bot; it describes *how* to review, never
*what matters* — that is `REVIEW.md`):

1. Read `context.md`, then the patches.
2. For each suspected problem, read the surrounding code, callers and tests.
   Trace every function the mechanism names; say what was traced and what
   was assumed (I-2 #12).
3. Form a hypothesis, then try to disprove it.
4. A claim about library behaviour cites the library source at the pinned
   version in the module cache.
5. Classify: introduced by this PR (Important or Nit) or already there
   (Pre-existing).
6. One finding per problem; list every location (I-2 #10).
7. Record what was checked and found clean, briefly.

**Shape, by phase:**

- *Phase 1:* one generalist reviewer step. Large PRs are chunked by
  directory into several steps sharing `context.md`.
- *Later, eval-gated:* a mix of quick whole-change and deep risky-part
  reviewers. A separate **security pass** (RP layer 4) is another reviewer
  with its own check run `ai-review/security`.
  As built (R-7 step 3): any second reviewer `ai-review/<name>` is the
  reference workflow with the name fixed, generated as
  `workflows/review-bot-<name>.yml` (`src/ci/reviewer-workflow.ts`; a test
  keeps `review-bot-security.yml` equal to the generator's output). It runs
  only when the variable `REVIEW_BOT_<NAME>` is `true`, and reads
  `REVIEW_BOT_<NAME>_MODELS`, `_THINKING`, `_PROVIDERS`, `_AGENT_DIR`,
  `_MAX_COST_USD` and `_TIMEOUT_MINUTES` before the main reviewer's. Its
  focus is the repository's `.review/reviewer-<name>.md` from the base
  branch, given to the reviewer after the other knowledge as "your focus";
  without that file the run is skipped as not onboarded for that reviewer.
  Check run, markers, prior state, records and store are its own; the main
  reviewer's comments are someone else's to it ([Q-95](07-roadmap.md#open),
  [Q-96](07-roadmap.md#open)).

**Limits** (safety, not optimization): per-step timeout and turn cap,
per-run spend cap (nested tool usage included), inactivity timeout. A
timed-out step is recorded and the run continues with what it has.

## S-5 — Verify

**Mechanical grounding (code):**

- Each `evidence.quote` must appear at the cited path and lines — in the
  head snapshot, or in the module cache for library citations. Otherwise →
  `refuted: evidence not found`.
- Important and Nit anchors must fall inside the PR diff. A finding
  anchored outside it is re-tagged Pre-existing or moved to the summary.
  An anchor that overlaps a hunk but runs past it is cut to that hunk:
  GitHub rejects a comment whose start or end is not a line of one hunk,
  and with it the whole review (seen on the pilot, a range past the end of
  a new file).
- Schema validity is already enforced by pi when the tool is called — an
  invalid call is returned to the model as an error and never reaches the
  orchestrator as a finding. Cross-field rules (for example `proposedIssue`
  only on Pre-existing) are checked in the tool itself. The orchestrator
  re-validates as defence in depth, which is also all that is left when a
  module replaces an output tool ([D-4](README.md#key-decisions)).
- Fingerprint not already posted on this PR.

**Adversarial verification (model, `verifier` role):** a fresh session per
finding with the same read-only tools, given only the finding and the
snapshots. Its task is to *disprove* the finding by reading code (this is
RP's "conclusions from subagents are claims to verify"). It returns
`submit_verdict`:

- `refuted` — with evidence proving the finding wrong. Dropped.
- `confirmed` — kept as `verified`.
- `inconclusive` — kept as `unverified`, and labelled so when posted.

Drop only on proof. No filtering on a quality score.

As built (R-4 step 3, for [Q-8](07-roadmap.md#decided-2026-11-15)): where an
`unverified` Important finding goes is an option, `reviewBot.unverified`
in `settings.json`, `--unverified`, or an eval variant's `unverified`.
`post` (the default, as before) makes it a thread labelled unverified;
`summary` lists it in the summary under "Unverified, not posted as
threads", leaves it out of the count line's Important number, and opens no
thread, so it does not block through conversation resolution. The record
keeps it as `published` with `postedIn: "summary"`. The base branch's YAML
cannot set it ([Q-43](07-roadmap.md#open)). Q-8 itself stays open until
eval data compares the two.

Nits are verified mechanically only; spending a model step on a nit is not
worth it.

## S-6 — Reconcile

- Deduplicate within the run by fingerprint, then by overlapping location
  and category.
- Against existing comments on the PR (I-2 #9):
  - same issue already raised by anyone, thread open or resolved → do not
    post again. The reviewer sees every comment and judges this. Code adds
    one mechanical rule: a Nit whose lines already carry someone else's
    thread is not posted. It never drops an Important finding, because a
    line comment says nothing about the issue and anyone, the PR author
    too, can leave one (H-54);
  - this bot's earlier finding, thread still open → re-check it against the
    new head and prepare a **thread reply**: "Verified fixed at `<sha>`"
    with what was checked, or "Still open at `<sha>`" with the remaining
    case.
  - this bot's earlier finding raised again in other words. As built (R-4
    step 2, `dedupeAgainstOwnThreads`): a live Important or Nit finding
    whose anchor overlaps the current lines of one of this bot's earlier
    threads, open, answered or resolved, with the same tag, is a
    `duplicate` naming that comment. It runs with the fingerprint check
    before verification, so a repeat costs no verifier step. Unlike the
    line rule above it may drop an Important finding: the bot's own thread
    on those lines says what it is about, and anyone else's does not
    (H-54). An outdated thread has no current lines and stops nothing
    ([Q-42](07-roadmap.md#open)).
- Apply limits from `REVIEW.md` (for example at most 3 Nits). Dropped nits
  are recorded, not posted. Important findings are never capped.

## S-7 — Publish

Performed by code with the write token; no model involved.

- **One** review per run, event `COMMENT` (I-2 #8), with inline comments for
  Important and Nit findings. Each comment starts with its tag (I-2 #3).
- **Thread replies** on this bot's earlier findings (from S-6). A thread the
  bot verified as fixed is also **resolved** by the bot, after the reply.
  The bot resolves only its own threads and only on "verified fixed"; a
  "still open" thread, a thread answered with `[wrong]` / `[intentional]` /
  `[not-worth-it]`, and anyone else's thread are left for people to resolve.
- **Text from the model or the PR is inert** (C-3, H-51). One module,
  `src/core/markdown.ts`, writes it into review bodies, comments, replies,
  and check-run and job summaries:
  - No images, raw HTML, links, tables or math. URLs, mentions,
    `other/repo#1` and lines that read as another bot's command are shown as
    inline code; mentions and commands also get a zero-width space.
  - Code spans and fenced code keep their content. A fence always closes.
    Only the typed `suggestion` field becomes a suggestion block; one with
    a bot command or marker in it is shown, not offered.
  - **Links to the same repository:** the only URL left live is
    `https://github.com/<this repository>/issues/<number>` as the whole of
    `proposedIssue`, printed from the trusted repository name. Other URLs of
    the repository are inert too: a fork's commits resolve under it, and
    code permalinks embed content. A plain `#123` or commit SHA is still
    linked by GitHub and can point only into the repository.
  - What remains: bots that search raw text for a word anywhere can still
    find it inside code, and the command list for lines without a `/`, `!`
    or `.` prefix is finite.
- **Summary body** (I-2 #11), assembled by code from typed parts:
  1. Round and commit range covered.
  2. Count line: "N important, M nits, K pre-existing", or a plain statement
     that there is nothing to fix.
  3. `Needs human: <what> in <file:line>. Explained in the description:
     yes/no.`, one line per note in a GitHub `[!WARNING]` alert right under
     the count, so it is the first thing a reader sees (I-2 #5). The alert
     syntax is written by code; each note is one sanitized line.
  4. Earlier findings: still open / verified fixed.
  5. Pre-existing items, each with a proposed `tech-debt` issue title or a
     link to the existing issue (I-2 #4).
  6. Questions.
  7. Checked, nothing found.
  8. Not run / partial-run note, and any tools active beyond the default.
  9. How to resolve: `[wrong]`, `[intentional]`, `[not-worth-it]`, as the
     last visible line.
- Hidden HTML marker on every comment: bot ID, run ID, fingerprint,
  `fingerprintVersion`. The summary carries the last reviewed SHA. This is
  the bot's whole per-PR state ([D-5](README.md#key-decisions)), together
  with the record that says which comments are the bot's:
- **Review record.** Right after posting, the bot writes the review's ID to
  `external_id` of its check run on the reviewed SHA. Neither login nor
  marker proves authorship: under the Actions token the login is shared
  with other workflows, and any bot that repeats PR text can repeat a
  marker (H-50). A summary counts only in a review made on the SHA it
  names, with a check run on that SHA, created by the bot's App, recording
  that review's ID; a finding only if it was posted with such a review. Any
  other marker is plain text, also one from before records existed or whose
  check run GitHub has deleted: the next run reviews in full and leaves
  those threads to people. The "could not complete" comment (S-9) is
  recorded the same way: its marker names the head it was written for, and
  that head's check run records the comment's ID. The bot edits only a
  comment so recorded; when the record is missing or cannot be read it
  posts a new one.
- **Complete the check run** `ai-review/<name>` with a conclusion and a
  one-line summary. The conclusion reports whether the *review ran*, not
  whether findings exist: `success` (reviewed), `skipped`, or `neutral`
  (could not complete). Open Important findings block merging through
  conversation resolution, not through this check.

## S-8 — Record

Write the run record ([A-6](02-architecture.md#a-6--run-record)), with
`scripts.json` when codemode was used, and upload both as a workflow
artifact. The review job writes nowhere else
([A-7](02-architecture.md#a-7--store)). Recording failures never affect the
review.

## S-9 — Failure behaviour

- **The check run is always completed** — on success, skip, timeout, model
  error, and crash (a final always-run step). An unfinished check would
  hold the PR in `review/bots` indefinitely.
- On internal failure: conclusion `neutral`, one short "review could not
  complete" comment updated in place (not repeated per push), and the PR
  proceeds to humans.
- Partial results are published and labelled partial in the summary.
- Provider errors: bounded retry with backoff. No automatic model failover
  in the first phases.
- A newer push cancels the in-flight run for the same PR; the cancelled
  run's check is superseded by the new head SHA's.
