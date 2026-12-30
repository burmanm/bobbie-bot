# 07 — Roadmap

Phases are ordered so that real usage starts early and measurement exists
before anything is tuned. Each phase has an exit criterion.

Relation to the review process's rollout (RP `01-steps.md`): the bot is what
RP Phase 5 integrates (RP T3). A repository gets the bot only after RP
Phase 2 (docs exist) and Phase 3 (repository readiness). R-0 to R-2 can be
built meanwhile and exercised in dry-run against the pilot.

## R-0 — Spike: pi integration — done

**Done 2026-11-15.** Results in
[spike-r0-findings.md](spike-r0-findings.md); the throwaway scripts are in
`spike/`. Outcome: SDK chosen, pi pinned to 1.5.2, `AgentStep` signature
proposed. It used a synthetic Go snapshot, not a cass-operator PR. Its
corrections to the trust model are in
[C-3a](06-ci-and-security.md#c-3a--pi-session-isolation).

Original scope: answer every question in
[F-6](01-foundation-pi.md#f-6--to-verify-in-the-phase-0-spike).

Deliver: a throwaway script that, through the pi SDK with an OpenRouter
model, runs one session with only read-only tools and `report_finding`
against an extracted snapshot of a cass-operator PR, loads nothing from the
snapshot's `.pi/`, and prints typed findings and token usage.

Exit: `AgentStep` interface agreed; SDK vs subprocess chosen; pi version
pinned.

## R-1 — Minimum useful reviewer (dry-run)

- `core`: types, diff parsing, fingerprint, `REVIEW.md` section parsing,
  summary assembly.
- Pipeline S-1 → S-4 (single reviewer) → mechanical grounding → S-6 → S-7 →
  S-8, with a `Platform` that prints instead of posting.
- Knowledge from the repository's `AGENTS.md`, `REVIEW.md` and vendored
  guidelines only ([A-5](02-architecture.md#a-5--knowledge-sources)).
- Output contract of
  [I-2](09-process-integration.md#i-2--contract-the-bot-must-honour): tags,
  pre-existing in summary, needs-human line, questions, summary format.

Exit: dry-run output on the PRs already reviewed by hand in
`review-process/Claude outputs/` is comparable in form, and an owner judges
it worth piloting.

## R-1a — pi-native configuration

The bot becomes a pi module that can load any pi module
([F-7](01-foundation-pi.md#f-7--configuration-follows-pi),
[D-19](README.md#key-decisions)). Best done before more repositories
install the R-2 workflow, because it changes that workflow's inputs.
Evidence: [r1a-proposal.md](r1a-proposal.md).

In order, each step one change that passes typecheck and tests:

| # | Step | Done when |
|---|---|---|
| 1 | Neutral working directory for sessions, `safe.bareRepository=explicit` ([C-3a](06-ci-and-security.md#c-3a--pi-session-isolation)) | The isolation test plants a working-directory config and an embedded bare repository and neither takes effect. Relative paths still resolve in head |
| 2 | Configuration: `reviewBot` in `settings.json`, `models.json`, model suffix, `.review/review-bot.yaml` narrowing only | A `models.json` endpoint works with no code change. The YAML cannot raise a limit or pick a model outside `enabledModels` |
| 3 | `pi-review` becomes a package with `/review-bot` ([F-3](01-foundation-pi.md#f-3--integration-shape)) | Fixture output through pi equals the CLI's. Every row of F-3's command table has a test |
| 4 | `review-bot setup`, module loading, per-role tools; the two open F-7 questions answered | Provider, tool, hook and tool-replacing fixture packages work. The hostile-PR test passes with them loaded. Setup runs no lifecycle scripts. An `AGENTS.md` or `SYSTEM.md` in the agent directory is refused. Loaded packages and versions are in the run record |
| 5 | Codemode, nested accounting, saved scripts, wider `scrubSecrets` pattern | An injected script gets no canary. Nested cost hits the cap. An endless script is stopped. A script from `scripts.json` can be replayed |
| 6 | Workflow, action, installing guide | One dry run on a cass-operator PR with codemode on and off, on Linux in the action image |

Step 4 does not ship before step 1.

Exit: a provider package, a tool-replacing package and codemode are each
enabled by editing only the agent directory; the same directory works for
`/review-bot` in pi; the hostile-PR test passes with all three enabled.

## R-2 — Live on the pilot

- GitHub `Platform`: review, thread replies, check run `ai-review/<name>`.
- Workflow with gate / prepare / review jobs; fork PRs; maintainer-only
  automatic review ([C-4](06-ci-and-security.md#c-4--fork-pull-requests-and-authorization)).
- Both identities ([C-5](06-ci-and-security.md#c-5--credentials-and-identity)).
- Go preparation step (module cache).
- Limits and failure behaviour; trust model in full, including the pi
  isolation regression test and `rg`/`fd` shipped in the action image
  ([C-3a](06-ci-and-security.md#c-3a--pi-session-isolation)) — not
  deferrable.
- Prebuilt action image pinned by digest, so the job holding the model key
  downloads nothing ([C-4](06-ci-and-security.md#c-4--fork-pull-requests-and-authorization)).
- Run record as artifact, with CI-wait and queue timestamps
  ([A-6](02-architecture.md#a-6--run-record)).
- Waiting for CI, opt-in per repository
  ([C-9](06-ci-and-security.md#c-9--waiting-for-ci)): gate check of the
  required checks, `workflow_run` / `status` re-triggers, timeout sweep.

Exit: runs on real cass-operator PRs, non-blocking (RP 5.9); every run
completes its check and leaves a record.

## R-3 — Measurement

The harvest job, its store and its reports move to a separate project
([Q-99](#open-questions), decided 2026-12-11); the eval stays.

- Harvest job and store ([A-7](02-architecture.md#a-7--store)); outcomes
  from reply prefixes ([L-2](04-learning-loop.md#l-2--signals)).
- Eval set: known-bad and known-clean PRs
  ([E-2](05-evaluation.md#e-2--corpus)); replay harness with mechanical
  diff. Judging stays outside the bot.
- Loop A report: `fixed` / `wrong` / `intentional` / `not-worth-it` shares,
  rounds-to-pass.
- Production metrics ([10-metrics.md](10-metrics.md)): per-PR metrics
  record written by the harvest job — cost, runs, rounds, findings by tag,
  rejected inside the bot and by people, human comments, missed findings,
  and timings (time to first bot review, bot phase, time to human-approval
  request, human review until merge). Weekly aggregate table in the report
  issue.

Started 2026-12-01 before R-2's exit was met: the pilot's PR volume is too
low for its acceptance runs to change the order of work, so issues found
there are fixed as they come.

In order, each step one change that passes typecheck and tests:

| # | Step | Done when |
|---|---|---|
| 1 | Outcome records and the store: L-2's signals as pure code in `core`; `Store` with a directory implementation for a reports repository ([A-7](02-architecture.md#a-7--store)) | Every L-2 row the harvest can detect has a test. Storing the same records twice changes no file. Nothing from a thread reply counts unless a person wrote it; a marker counts only on a comment a run record lists |
| 2 | `review-bot harvest` and its workflow: run-record artifacts since the last harvest, review threads, writes to the store ([O-2](10-metrics.md#o-2--how-the-numbers-are-collected)). Several repositories per run, from the reviewed repository's workflow, the reports repository's workflow or a workstation ([A-7](02-architecture.md#a-7--store)) | A fake GitHub with two PRs harvested twice gives the same store. The job has only `actions: read` and `pull-requests: read` on the reviewed repositories and executes nothing from a PR or an artifact. With a user's token the client sends only reads (H-79); a repository that cannot be read does not stop the others |
| 3 | Per-PR metrics record ([O-1](10-metrics.md#o-1--what-is-measured)): runs, rounds, cost, findings and outcomes, human comments, missed findings, timings | Each per-PR row of O-1 has a test on a fixture timeline. Cost from steps with incomplete usage (ACP agents that report none) is shown apart, never as 0 |
| 4 | Loop A report: outcome shares, rounds-to-pass, weekly aggregates from the store, as Markdown and JSON ([E-3](05-evaluation.md#e-3--metrics)) | The report is rebuilt from the store alone, and its text is inert (H-51) |
| 5 | Eval: corpus manifest in `evals/`, `review-bot eval` replay with a capturing platform, mechanical diff, offline metrics ([E-2](05-evaluation.md#e-2--corpus), [E-4](05-evaluation.md#e-4--replay-harness)) | A fixture corpus replayed with the scripted model gives E-3's four numbers; two variants give "newly hit" and "no longer hit" |

Steps 1 and 2 implemented 2026-12-01 (branch `r3-measurement`); the
harvest has not run against GitHub yet. Harvesting several repositories,
from the reports repository or a workstation, added the same day. Step 3
implemented 2026-12-01: the per-PR metrics record, with the PR timeline
read by the harvest; the definitions it chose are in
[10-metrics.md](10-metrics.md#o-1--what-is-measured) ("As built"). Left for
later: per-run runner queue time from the Actions jobs API, and escaped bugs
from `Follow-up to: #N`. Step 4 implemented 2026-12-01: `review-bot report`
builds the weekly aggregates per repository from the store's metrics and
outcome records alone, as JSON (`kind: "report"`) and Markdown, broken down
by served models and method-skill hash; its definitions are in
[10-metrics.md](10-metrics.md#aggregates) ("As built"). The learn job does
not post it to its report issue yet, and the per-`REVIEW.md`-line outcome
mix of E-3 needs the learn job's clustering (L-4). The Prometheus series a
later `MetricsSink` exports are named in
[O-5](10-metrics.md#o-5--prometheus-series); the delivery is Q-26.
Step 5 implemented 2026-12-01: `review-bot eval` replays a corpus manifest
(format in [`evals/README.md`](../../evals/README.md)) through the real
pipeline for each variant of a variants file, with a platform that captures
the would-be reviews, and writes E-3's four numbers per variant and each
variant's diff against the baseline as JSON (`kind: "eval"`) and inert
Markdown; its definitions are in
[05-evaluation.md](05-evaluation.md#e-3--metrics) ("As built", E-2, E-3,
E-4) and the how-to in [running-eval.md](../running-eval.md). Tested on a
three-case fixture corpus with the scripted model only. Left for later: a
real corpus in `evals/`, a knowledge git ref as a variant input, running
cases in parallel, and the learn job's use of the replay (L-4 step 6).

ACP usage was step 6 here; it moved to R-7 on 2026-12-01, since it needs
the agent's own records (Q-21) and nothing else in R-3 depends on it.

Exit: baseline numbers on the eval set; the acceptance procedure
([E-5](05-evaluation.md#e-5--acceptance-procedure)) is usable.

Status 2026-12-01: the acceptance procedure's tooling is usable, since
`review-bot eval` gives the report and diff E-5 step 3 attaches to a PR.
The exit is not met: there is no real corpus yet (the cass-operator audit
cases and the seed dry-run PRs need owner-confirmed locations, E-2), and no
replay with a real model has run, so there are no baseline numbers.

Placed before further pipeline work on purpose: everything after this is
justified by it.

## R-4 — Precision and convergence

- Adversarial verifier ([S-5](03-review-pipeline.md#s-5--verify)).
- Incremental re-review with "verified fixed / still open" replies; no
  repeats across bots and humans.
- Per-area `REVIEW.md`.

Most of this was built before the phase started: the verifier step with
`submit_verdict`, mechanical grounding, the re-check of this bot's open
threads with "Verified fixed" / "Still open" replies, resolving its own
fixed threads and the incremental scope came with the pipeline in R-1
(2026-11-18; S-5, S-6, S-7, Q-9), and per-area `REVIEW.md` (skip paths and
nit caps per directory, A-5) on 2026-11-20. The steps below are what was
still missing.

In order, each step one change that passes typecheck and tests:

| # | Step | Done when |
|---|---|---|
| 1 | Base merged into the PR since the last review → full scope ([S-1](03-review-pipeline.md#s-1--intake)) | A merge of the base branch gives a full review with the reason recorded; the author's own commits still give an incremental one |
| 2 | No repeats of this bot's own earlier findings ([S-6](03-review-pipeline.md#s-6--reconcile), I-2 #9) | A finding raised again with another fingerprint, the same tag, on the lines of the bot's earlier thread (open, answered or resolved) is a duplicate before verification, so no verifier step is spent on it; one of another tag, or on an outdated thread's old lines, is reviewed as before |
| 3 | Where an unverified Important finding goes, as an option ([Q-8](#decided-2026-11-15)) | `post` (as now) or `summary`; set in `settings.json`, by flag and by an eval variant; with `summary` the finding is listed in the summary, opens no thread, and the record says so |
| 4 | The verifier's effect in the eval ([E-3](05-evaluation.md#e-3--metrics)) | Per variant: findings refuted inside the bot, how many of them would have hit an expected issue, and published findings labelled `wrong` |

Steps 1 to 4 implemented 2026-12-01 (branch `claude/r4-precision-10223f`),
tested with fakes and the scripted model only. Step 1: a re-review is
incremental only when every change since the last reviewed head is a
change of the PR's own diff, else full with the reason in the summary and
the record ([S-1](03-review-pipeline.md#s-1--intake), Q-41). Step 2: a
finding raised again on the lines of the bot's own earlier thread, same
tag, is a duplicate before verification
([S-6](03-review-pipeline.md#s-6--reconcile), Q-42). Step 3:
`unverified: post | summary` in `settings.json`, by flag and per eval
variant ([S-5](03-review-pipeline.md#s-5--verify), Q-43); Q-8 stays open
until an eval compares them. Step 4: the eval reports what the verifier
refuted, what it lost, and the labelled-`wrong` share
([E-3](05-evaluation.md#e-3--metrics)). Left as built, recorded as Q-44:
a "Still open" reply and a model re-check on every round while a thread
stays open. Not built: replaying later rounds in the eval (Q-31), so
incremental re-review and rounds-to-pass are measured online only.

Exit: `wrong` share lower than the R-3 baseline with no known-bad case
lost; rounds-to-pass not higher.

Status 2026-12-01: the exit is not met and cannot be checked yet. It
compares against R-3's baseline, which does not exist: there is no real
corpus and no replay with a real model (R-3's status). `wrong` share and
rounds-to-pass are production numbers from the harvest and the report,
so they also need the bot running on real PRs after this change. Once a
corpus exists, an eval with the verifier off and on, and with
`unverified` `post` and `summary`, gives the offline half and settles
Q-8.

## R-5 — Learning

- Learn job: deterministic cluster report first; optional model drafting
  and PRs to `REVIEW.md` later
  ([L-4](04-learning-loop.md#l-4--proposing-reviewmd-changes)).
- Pruning and follow-`REVIEW.md` data
  ([L-6](04-learning-loop.md#l-6--pruning)).

In order, each step one change that passes typecheck and tests:

| # | Step | Done when |
|---|---|---|
| 1 | Cluster report from the store alone: select, cluster, threshold ([L-4](04-learning-loop.md#l-4--proposing-reviewmd-changes) steps 1–3), each cluster's L-4 step 4 action as a suggestion, check candidates flagged ([L-5](04-learning-loop.md#l-5--promotion-to-a-deterministic-check)), missed issues clustered by place; `review-bot learn report` as JSON (`kind: "learn"`) and Markdown | A fixture store gives the expected clusters; only maintainers' replies count towards the 3-PR threshold ([L-8](04-learning-loop.md#l-8--guardrails)); the same store gives the same bytes; reply text is inert (H-51) |
| 2 | Per-`REVIEW.md`-line data ([L-6](04-learning-loop.md#l-6--pruning), E-3): citations and outcome mix per line, lines not cited in a long window, citations that match no line, a spot-check sample of reviews and the lines they applied | A fixture `REVIEW.md` and store give each line's counts; a line cited outside the window, or in a section that never yields findings, is no prune candidate |
| 3 | The report issue and the learn workflow ([L-1](04-learning-loop.md#l-1--shape-of-the-loop), L-8): the learn report and the Loop A report posted to one issue per reviewed repository, labelled `agent/review-learn`, in the reports repository; learn PRs' acceptance measured; action command `learn`; kill switch | A fake GitHub sees the issue created once and then edited in place; the workflow's jobs have exactly their C-5 permissions, the container never holds a write token for a reviewed repository, and the job is off by a variable |
| 4 | Drafting with the optional `learner` role (L-4 steps 4–5): one `submit_proposal` per cluster, the edit applied to `REVIEW.md` by code, the proposal stored | With the scripted model a cluster gives a stored proposal whose edit applies; an edit that does not apply, or is too large, is refused; without a `learner` role nothing is drafted |
| 5 | Validation by replay (L-4 step 6): the source PRs as an eval corpus, baseline and edited `REVIEW.md` as variants, through `review-bot eval`'s replay; a mechanical verdict; the eval report attached | On a fixture corpus with the scripted model, a "Don't flag" proposal passes when the unwanted findings go and no `fixed` one is lost, and fails otherwise; a "Focus on" proposal passes only when the missed issue is found |
| 6 | Learn PRs (L-4 step 7, L-8): a validated proposal becomes a PR on an `agent/review-learn/*` branch with the evidence and replay report; review budget, no duplicates, report-only by default | A fake GitHub: at most the budget of open learn PRs; a proposal already open, merged or closed unmerged is not proposed again; a `REVIEW.md` changed since drafting is not overwritten; nothing is opened unless PRs are switched on |

Steps 1 to 6 implemented 2026-12-01 (branch `claude/r5-learning-e9f8e8`),
tested with fakes and pi's scripted provider only. `review-bot learn` has
five subcommands: `report` (steps 1–3, the clusters; with `--review-md` or
`--from-github` also L-6's per-line data and the learn PRs' acceptance),
`publish` (the report issue), `draft` (the optional `learner`), `validate`
(the replay) and `propose` (the PRs). `workflows/review-bot-learn.yml`,
for the reports repository, runs the report weekly, commits it under
`review-bot-learn/`, posts one issue per reviewed repository from a job
with only `issues: write`, and opens learn PRs only with
`REVIEW_BOT_LEARN_PRS=on`. The choices are Q-45 to Q-57 and the "As
built" notes in [04-learning-loop.md](04-learning-loop.md). Not built:
drafting and validation in the workflow (both run a model, validation on
PR content: they run where `eval` runs, Q-54); the learner merging or
splitting clusters; teaching comments (`rule:`) and escaped bugs as
signals, which the harvest does not collect; per-area `REVIEW.md` files;
proposals for `AGENTS.md` or shared guidelines (L-3 levels 4–5); L-5's
check candidates beyond flagging them (R-6).

Exit: at least one cycle where merged proposals pass E-5 and the `fixed`
share does not fall.

Status 2026-12-01: the exit is not met and cannot be checked offline. It
needs a store with real outcomes from the pilot (none yet reach 3 PRs per
cluster), a `learner` and a reviewer model run for real (`learn draft`,
`learn validate`), code owners merging a proposal, and the `fixed` share
of the weeks after the merge from the harvest and the report. Until then
the learn workflow can run report-only, which needs only the harvested
store.

## R-6 — Promotion to checks

- Evaluate the saved codemode scripts ([A-6](02-architecture.md#a-6--run-record))
  as check candidates: how many are detectors rather than one-off searches,
  and do they hold on must-flag and must-not-flag fixtures.
- Check-candidate detection, fixtures, PR adding the check and deleting the
  `REVIEW.md` line
  ([L-5](04-learning-loop.md#l-5--promotion-to-a-deterministic-check)).

Built on R-5: the learn report already flags check candidates (a `fixed`
cluster, mostly mechanizable, in a mostly-`fixed` group), and `learn
propose` already opens PRs within L-8's guardrails. The steps below are
what was missing.

In order, each step one change that passes typecheck and tests:

| # | Step | Done when |
|---|---|---|
| 1 | Saved scripts back from the store and their census ([A-6](02-architecture.md#a-6--run-record)): each script linked to the findings it produced (`scriptId`), classed by mechanical rules as a detector, a one-off search, other, or not replayable; `review-bot learn checks` reports the counts, overall and per check candidate | Fixture scripts give the expected classes; a script whose source was cut or redacted, or that failed, is never a detector; the report is inert (H-51) |
| 2 | Fixtures from history ([L-5](04-learning-loop.md#l-5--promotion-to-a-deterministic-check) step 2): for each check candidate, must-flag cases (the flagged lines at the reviewed head) and must-not-flag cases (the same file at a later reviewed head of the PR, after the fix), read from a local clone | A fixture git repository gives the flagged and fixed snippets; a finding with no later head is listed as having no must-not-flag case |
| 3 | Do the scripts hold (R-6 item 1): each detector script of a candidate replayed without a model on the trees of its must-flag and must-not-flag cases | A grep detector that reports the flagged lines and not the fixed ones holds; one that also reports the fixed version, or misses the flagged one, does not; a one-off script is not replayed |
| 4 | The check (L-5 steps 1, 3, 4): a held grep detector becomes a check script for the repository's CI with a test that makes it fail on purpose and prints how many files it checked; run in-process on the fixtures and over the default branch; stored as a check proposal | The generated check fails on the must-flag fixture and passes on the must-not-flag one; hits on the default branch are listed as probable false positives; a pattern outside the safe subset is refused |
| 5 | Check PRs (L-5 step 5, L-8): the check, its fixtures and test added and the cited `REVIEW.md` line deleted, in one PR from `agent/review-learn/<id>`, within the learn PR budget and its no-duplicates rule | A fake GitHub: the PR adds the files and removes the line on the branch only; a check proposal already open, merged or closed is not proposed again; the propose job's permissions are unchanged |

Steps 1 to 5 implemented 2026-12-01 (branch `claude/r6-checks`, on top of
R-5's branch), tested with fakes, a local git history and pi's replay
without a model. `review-bot learn checks` gives the census of saved
scripts and each check candidate's scripts; `--repo-dir` adds fixtures
from history, `--replay` replays the detector scripts on them, `--build`
stores a check proposal; `learn propose` opens its PR. The choices are
Q-58 to Q-63 and the "As built" notes in
[04-learning-loop.md](04-learning-loop.md) (L-5). Not built: linter
configuration, AST rules and Go programs as checks (Q-61); a check from a
detector with several searches, or from a model (the `learner` drafting a
check); editing CI from the PR (Q-63); replays and check building in the
learn workflow (they run model-written scripts on PR content, so they run
on a workstation, like `eval`); the merge commit as a must-not-flag head
(Q-59); the eval corpus as a second scan (L-5 step 4 names it; there is
no real corpus yet).

Exit: at least one class of finding moved from model to CI.

Status 2026-12-01: the exit is not met and cannot be checked offline. It
needs reviews with codemode on (scripts saved), a cluster of fixed,
mechanizable findings over 3 PRs, a detector that holds on their history,
and a code owner merging the check PR with the check wired into CI. Until
codemode runs on the pilot there are no saved scripts to count, so R-6's
first question ("how many are detectors") has no answer yet either; the
census reports it once there are.

## R-7 — Scale-out (each item eval-gated)

- Security pass as a second reviewer with its own check run (RP layer 4).
- Reviewer mix and specialists.
- More languages: TypeScript, Java, Python preparation steps. The pipeline
  itself is language-neutral; only `prepare` and the shared guidelines
  differ.
- Cost work (below).
- Integrations through pi packages / MCP: issue tracker context, chat.
  R-1a makes them loadable; choosing and evaluating them is this item.
- Import and diff of independently produced reviews
  ([L-7](04-learning-loop.md#l-7--teaching-and-interviewing-outside-the-bot)).
- Metrics export to an external backend through `MetricsSink` (OTLP
  first), from the harvest job only
  ([O-2](10-metrics.md#o-2--how-the-numbers-are-collected)).
- ACP agents as a pi provider package, so they too are configured in
  `settings.json` ([F-7](01-foundation-pi.md#f-7--configuration-follows-pi)).
- ACP usage post-processor (moved from R-3 step 6 on 2026-12-01). An ACP
  agent reports usage only if it sends it over ACP (`usage` on the prompt
  response, `usage_update` for cost). Without it the step's cost is 0 with
  `usageComplete: false`, and the job log does not help: the agent's stderr
  is kept only as a 4 KiB tail for error messages. A per-agent tool, named
  in the ACP agent definition, runs right after an ACP step on the machine
  that ran it, and reads the agent's own records (bob first) to fill the
  step's tokens, cost and model when the agent did not report them over
  ACP. The result says where each figure came from (ACP, post-processor, or
  none) and whether the cost is billed or estimated; it never replaces
  figures the agent reported over ACP. Only numbers and model ids enter the
  run record, never log text, since the artifact can be public
  ([A-6](02-architecture.md#a-6--run-record)). Done when a fixture of bob's
  records gives the step's usage, a missing or unreadable record leaves
  `usageComplete: false`, and nothing but the parsed numbers reaches the
  record. Where bob keeps them is in Q-21.

  As built (R-7 step 2, `src/agent/acp/usage.ts`): the ACP agent
  definition's `"usage": "bob"` names the post-processor. After the
  session ends it reads bob's `tasks` row whose `env.workspace` is the
  step's working directory (falling back to the `messages`' spends), with
  `node:sqlite`, read-only, and records `usage.agent` (status, cost in
  `bob-cost`, `billed: false`, largest `contextTokens`) and
  `usage.sources` (tokens, cost, model: `acp`, `configured`,
  `post-processor` or `none`). bob's model id fills the served model only
  when ACP named none. The shape was confirmed on this machine's bob store
  from earlier bot runs (cost = sum of message spends, `contextTokens` the
  largest context), so the two paid dry runs were not needed
  ([Q-93](#open-questions), [Q-94](#open-questions)).

Each item that changes reviews is built off by default; turning it on is
the eval-gated part, and needs a real corpus (R-3's status). In order, each
step one change that passes typecheck and tests:

| # | Step | Done when |
|---|---|---|
| 1 | Metrics export: the O-5 series from the store as an OpenMetrics text file (`review-bot metrics`, `harvest --metrics-out`), and an OTLP/HTTP push ([O-2](10-metrics.md#o-2--how-the-numbers-are-collected) point 4, [O-5](10-metrics.md#o-5--prometheus-series), Q-26) | The same store gives the same bytes; every family has a test; a store with 2 models and 2 method hashes stays within O-5's budget; a fake receiver gets the OTLP request, and a failure leaves the store as it was |
| 2 | ACP usage post-processor, bob first ([A-6](02-architecture.md#a-6--run-record), Q-21, Q-27) | A bob database the test creates gives the step's cost and model; a missing or unreadable one leaves `usageComplete: false`; figures the agent reported over ACP are never replaced; only numbers and model ids reach the record |
| 3 | Security pass: a second named reviewer with its own check run, off by default (RP layer 4, [S-4](03-review-pipeline.md#s-4--review)) | Two reviewers on one PR keep apart checks, markers, threads, records and stores; the second one's focus comes from configuration, not from code |
| 4 | ACP agents as a pi provider package ([F-7](01-foundation-pi.md#f-7--configuration-follows-pi)) | Built, or the reason pi 1.5.2 does not allow it recorded |
| 5 | Import and diff of independently produced reviews ([L-7](04-learning-loop.md#l-7--teaching-and-interviewing-outside-the-bot)) | A review in GitHub payload shape, from elsewhere, is diffed mechanically against a replay's captured review |
| 6 | Other offline items: preparation steps for other languages | Skipped; see below |

Steps 1 to 5 implemented 2026-12-02 (branch `claude/r7-scale-out`), tested
offline with fakes, fixture databases and the scripted model; nothing ran
against GitHub, a metrics receiver or a real model. Step 1: `review-bot
metrics` and `harvest --metrics-out` write O-5's series as an OpenMetrics
file from the store, and `--otlp` pushes them
([O-5 "As built"](10-metrics.md#as-built-r-7-step-1), Q-26, Q-90 to Q-92).
Step 2: an ACP agent definition can name a usage post-processor; bob's is
built and reads its SQLite store read-only after each step, recording its
cost as an estimate in its own unit (Q-93, Q-94). Step 3: a second
reviewer, `ai-review/security`, is a generated copy of the reference
workflow, off by default, whose focus is the repository's
`.review/reviewer-security.md` ([S-4](03-review-pipeline.md#s-4--review),
Q-95, Q-96). Step 4: ACP agents are configured in `settings.json`
(`reviewBot.acpAgents`), but not as a pi provider package, which pi 1.5.2
cannot host (Q-97). Step 5: `review-bot compare` diffs an independent
review against the bot's
([L-7](04-learning-loop.md#l-7--teaching-and-interviewing-outside-the-bot),
Q-98).

Skipped, and why:

- **Preparation steps for TypeScript, Java and Python.** Each runs a
  package manager on manifests the PR controls, in a job with network.
  Go's step was hardened and probed against the real `go`; the others
  each have a way to run code that a fake cannot show is closed: npm reads
  the PR's `.npmrc` (`git`, `script-shell`) and fetches git dependencies,
  pip builds source distributions to read their metadata, and Maven and
  Gradle run the build's plugins and scripts. Each needs probing with the
  real tool and a C-4 review before it is built.
- **Reviewer mix and specialists**, **cost work** (R-D's techniques) and
  **integrations** (issue tracker, chat): choosing them is the eval-gated
  part, and needs R-3's real corpus and cost distribution, which do not
  exist yet.
- **Turning on** the security pass or an OTLP push anywhere: owner
  decisions, and the eval gate for the security pass needs the corpus.
- The two paid bob dry runs: bob's database shape was confirmed read-only
  from earlier runs' records on this machine, so they were not needed.

## R-8 — Review console

Moves to the harvest project with the store it shows
([Q-99](#open-questions), decided 2026-12-11).

Proposed 2026-12-01. A central, read-only view of what the store already
holds: per organization and repository, runs, cost, findings and outcomes,
rounds, human comments, missed findings and timings
([O-1](10-metrics.md#o-1--what-is-measured)), and after R-10 every
auto-merge verdict with the rule and guard behind it. It reads only the
store ([A-7](02-architecture.md#a-7--store)): it holds no model key and
writes nothing to GitHub.

It needs only R-3 steps 3 and 4 (the per-PR record and the report's JSON),
so it can be built next to R-4 to R-7 rather than after them.

- First form: a static site built from the reports repository by that
  repository's workflow, from the same JSON as the Loop A report. No server
  and no database, so D-5 and D-13 still hold. A served application only
  when the static form is shown to fall short, for example access control
  finer than the reports repository's ([Q-25](#open-questions)).
- It shows no more than the reports repository does. A private reports
  repository cannot be published as a public site
  ([C-7](06-ci-and-security.md#c-7--privacy-and-data-handling)).
- Finding text, PR titles and reply text come from the model or the PR and
  are rendered inert: escaped, no links to other hosts (H-51,
  [S-7](03-review-pipeline.md#s-7--publish)).

Built on R-3 (the per-PR records and the Loop A report's JSON) and R-10
(the verdicts in the run records and the shadow outcomes); nothing new is
collected.

In order, each step one change that passes typecheck and tests:

| # | Step | Done when |
|---|---|---|
| 1 | The console's data from the store alone (A-7, O-1): per organization and repository the Loop A report's JSON, and per PR its metrics, outcomes, runs (cost, conclusion, findings by tag, verdict) and a timeline of what happened, in time order | A fixture store gives the expected data; the same store gives the same bytes; no clock is read |
| 2 | Static pages from that data: an index of organizations and repositories, a page per repository with every table of the R-3 report and the auto-merge shadow table, a page per PR with its numbers, runs, findings, verdicts and timeline | Every number of the report's JSON is on the repository page; text from the PR, the model or replies is escaped and inert, no link leaves the site, no script; the pages forbid everything but inline style |
| 3 | `review-bot console --store --out` writes the pages and the data | On a fixture store, every harvested repository and PR has its page; two builds are identical; the command reads no token and no network |
| 4 | The reports repository's workflow builds the console from its store and keeps it as an artifact; publishing it as GitHub Pages only when the owner opts in, and never a private repository's as a public site (C-7) | The build job has `contents: read` only and no secret; the Pages job runs only on opt-in, with `pages: write` and `id-token: write` only, and not for a private repository unless the owner says its Pages site is private |

Steps 1 to 4 implemented 2026-12-02 (branch `claude/r8-console`, on R-10
merged with master), tested with a fixture store and fakes only.
`src/core/console.ts` builds the data, `src/core/console-html.ts` the
pages, `review-bot console --store --out` writes them, and
`workflows/review-bot-console.yml`, for the reports repository, builds
them after each harvest as an artifact and publishes GitHub Pages only
on opt-in. The choices are Q-79 to Q-82 and H-87. Not built: editing
rules from the console (Q-82); sorting, filtering and search, which need
a script (Q-80); links to GitHub (Q-80); finer access control than the
reports repository's, which needs a served application, a project of
its own (Q-25); hosts
other than GitHub Pages; the console reading the rules repository itself
(it shows the verdicts' rules and guards as the run records name them).

Exit: every number in the R-3 report, and each PR's timeline, can be
browsed for every harvested repository, rebuilt from the store alone.

Status 2026-12-02: the exit is met offline. On a fixture store with two
organizations, every number of `review-bot report --format json` is on
its repository's page, every PR the store has (also one with only a gate
record) has a page with its timeline, and two builds are byte for byte
the same (`src/cli/console.test.ts`). Not exercised: the workflow on
GitHub, a real store, and GitHub Pages; the size of a console for a
large store is untested.

## R-9 — Central rules

Proposed 2026-12-01. Rules kept outside the reviewed repository, for a
whole organization or for one repository, that the bot reads together with
the repository's own files. They add to
[A-5](02-architecture.md#a-5--knowledge-sources) and do not replace
`REVIEW.md`. [Q-22](#decided-2026-11-15) (decided 2026-12-01) amended
[P-10](README.md#principles) and [D-6](README.md#key-decisions) for it and
added [D-20](README.md#key-decisions).

- **Where.** A rules repository per organization (a new one, the reports
  repository, or the source-of-truth repository the shared guidelines come
  from), laid out as `org/` and `repos/<name>/`. C-3 already allows the
  agent directory to come from a pinned organization repository; this
  extends the same idea to knowledge.
- **Changed only by a merged PR.** The merge stays the trust line
  ([D-19](README.md#key-decisions)) and every change has a reviewable
  history ([P-6](README.md#principles)). The console (R-8) edits a rule by
  opening a PR against the rules repository. It is an editor, not a
  second store.
- **Read at a recorded SHA.** The run record stores the rules repository's
  SHA next to the base SHA, so every run can still be reproduced
  ([P-5](README.md#principles)). Reading a private rules repository from the
  review job needs the GitHub App, because the Actions token cannot read
  another private repository
  ([C-5](06-ci-and-security.md#c-5--credentials-and-identity)).
- **Precedence.** Review guidance from every level goes to the reviewer,
  most specific last: organization, then central per-repository, then the
  repository's own `REVIEW.md`, which wins on conflict. Guards (R-10) work
  the other way: a guard set at any level holds, and a repository cannot
  lift an organization guard.
- **Learning.** A level-5 lesson ([L-3](04-learning-loop.md#l-3--where-a-lesson-lands))
  can become a PR to the rules repository instead of to the shared
  guidelines.

Built on the knowledge prototype of R-2 (the action's `knowledge` input,
`--knowledge-dir`): another repository's files could already replace the
base branch's, but not add to them, with no level, no precedence and no
commit in the run record. The steps below are what was missing.

In order, each step one change that passes typecheck and tests:

| # | Step | Done when |
|---|---|---|
| 1 | Central rules in the review ([A-5](02-architecture.md#a-5--knowledge-sources), D-20): a rules tree's `org/` and `repos/<name>/` (`REVIEW.md`, `<name>-guidelines.md`) read next to the base branch's files; given to the reviewer organization first, the repository's own last; their skip paths and nit caps combine as area files do; the run record names the rules repository and commit; `review --rules-dir`, with the commit from `rules.json` or `--rules-ref`; on a PR to the rules repository itself, `org/` and `repos/` count as knowledge the PR edits | With the scripted model, a skip path that exists only in `org/REVIEW.md` keeps a file out of the review, and the context lists the levels in order; the record has the rules commit; a rules directory with no named commit is refused; nothing outside the two level directories is read |
| 2 | Guards for R-10: the `guards.yaml` schema at each level (organization, central per repository, the repository's `.review/guards.yaml` on the base branch), merged so that a guard at any level holds; matching as pure code in `core`; loaded and recorded by the review, acted on by nothing yet | A repository's file cannot remove, disable or narrow an organization guard, by the same id or otherwise; an unreadable guard file holds as a guard on every PR; fixtures for each condition |
| 3 | Fetching the rules in CI ([C-3](06-ci-and-security.md#c-3--trust-model), [C-5](06-ci-and-security.md#c-5--credentials-and-identity)): `review-bot fetch-rules` copies only those files from the rules repository's default branch head or a pinned commit, through the API; the gate fetches them once it decides to review, with a token of its own (the App's, `contents: read` on the rules repository alone) that no other container gets; they reach the review job as an artifact of their own, mounted read-only | A fake GitHub: other paths, symlinks, too many files or bytes are refused, and the commit is the default branch head's, never a PR's; `run.sh`: only the fetch container gets the rules token, the review mounts the rules read-only; the workflow's rules token asks for `contents: read` only |
| 4 | Rules in the eval ([E-2](05-evaluation.md#e-2--corpus), Q-33): a variant may name a rules directory, read as the review reads it | Two variants differing only in their rules give different contexts on the same case; the run record of each names its rules commit |
| 5 | Shared lessons ([L-3](04-learning-loop.md#l-3--where-a-lesson-lands) level 5) in the learn report: the same kind of comment over the threshold in two or more repositories, with the rules repository's `org/REVIEW.md` as where it would land | A fixture store with the same cluster in two repositories lists one shared lesson naming both; one repository alone, or one under the threshold, gives none |
| 6 | Learn PRs to the rules repository: a proposal may target `org/REVIEW.md` or `repos/<name>/REVIEW.md` there; drafting reads that file, validation replays with the edited rules as the candidate, and `learn propose` opens the PR on the rules repository under the same budget, markers and blob checks | A fake GitHub: the PR edits only the target file on an `agent/review-learn/*` branch of the rules repository; a target changed since drafting is not overwritten; a repository with no `REVIEW.md` of its own but a central one gets its proposals there |

Steps 1 to 6 implemented 2026-12-02 (branch `claude/r9-rules-0fa4c5`, on
top of R-6's branch), tested with fakes, local directories and pi's
scripted provider only. The review reads `--rules-dir` (with `rules.json`
or `--rules-ref`) next to the base branch's files and records the rules
commit in `versions.rules`; `review-bot fetch-rules` and the reference
workflow fetch the rules in the gate with a token of their own and hand
them to the review job as the `review-bot-rules` artifact
(`REVIEW_BOT_RULES_REPO`, `REVIEW_BOT_RULES_REF`); guards are merged and
recorded for R-10; eval variants take `rules`; the learn report lists
shared lessons; learn proposals can target the rules repository. The
choices are Q-64 to Q-71, H-83 to H-85, and the "As built" notes in
[02-architecture.md](02-architecture.md) (A-5, A-6),
[06-ci-and-security.md](06-ci-and-security.md) (C-3, C-5) and
[04-learning-loop.md](04-learning-loop.md) (L-3, L-4). Not built: the
console editing rules by PR (R-8 has no console yet); acting on guards
(R-10); central `AGENTS.md`, bot settings and per-area files (Q-64);
drafting a shared lesson as such, and replaying more than one
repository's PRs for an `org/REVIEW.md` edit (Q-71); enforcing that the
rules repository's default branch takes only reviewed PRs, which is its
branch protection (Q-69).

Exit: a rule that exists only in the rules repository changes a review;
the run record names the rules SHA; a PR to the reviewed repository cannot
change the rules its own review used.

Status 2026-12-02: the exit is met offline and not yet on GitHub. With the
scripted model, a skip path that exists only in `org/REVIEW.md` keeps a
file out of the review and the central files reach the reviewer in order
(`src/pipeline/run.test.ts` "central rules"); the run record names the
rules repository and commit; the rules are read from the rules
repository's default branch head or a pinned commit and never from a PR,
with a token no other container gets (`src/ci/rules.test.ts`,
`src/ci/run-sh.test.ts`, `src/ci/workflow.test.ts`, H-83). Not exercised:
a real rules repository, the App installed on it and a review job reading
it on GitHub, and a model following a central rule rather than a scripted
one. Those need real-world setup: a rules repository with branch
protection, the App's installation and the variables in a pilot
repository.

## R-10 — Auto-merge rules

Proposed 2026-12-01. Some classes of PR, low-impact in most cases, are
merged without a person when both the review and a rule allow it. This
follows Qodo's auto-approval workflows (announced 2026-11-18). Their
criteria are finding severity and category, how much the change touches,
and compliance with the team's rules. Guards stop auto-approval for
listed repositories, paths and authors (coding agents included). The
decision is checked again on every commit and withdrawn when it no longer
holds, and the approval names the workflow that granted it. Qodo either
approves as a bot or only adds a label.

How it fits this plan:

- **The review never approves** ([P-8](README.md#principles), I-2 #8).
  On each head SHA it computes an *eligibility verdict* and publishes it,
  naming the rule and every guard it checked (a check run, or the output of
  the existing `ai-review/<name>` check). The merge is done by the PR state
  job, a workflow of its own with its own permissions, through GitHub
  auto-merge or directly, and branch protection still applies
  ([D-10](README.md#key-decisions),
  [I-1](09-process-integration.md#i-1--what-lives-where), [Q-23](#open),
  [Q-102](#open)). The job approves what it merges ([Q-105](#open)).
- **The verdict is code** ([P-1](README.md#principles)). A rule combines
  mechanical conditions (every changed path matches the rule's globs, size
  limits, author allowlist, labels, CI green)
  with conditions on the review result (no Important findings, no
  `Needs human:` line, check completed as success rather than skipped, no
  unresolved threads). The model contributes only its findings. No model is
  asked whether a PR is safe to merge.
- **The mechanical conditions bound the risk.** A subverted reviewer can
  hide findings, so the model staying silent is never enough on its own.
  Today C-3's worst case is a bad comment; with R-10 it becomes a merged PR
  inside a rule's class. That is why every rule needs a mechanical limit on
  what it lets in.
- **Never eligible:** a PR that changes the rules, workflows, `REVIEW.md`,
  `AGENTS.md`, `CODEOWNERS`, the bot's configuration or the agent directory
  ([C-3](06-ci-and-security.md#c-3--trust-model) reviews such a PR under the
  old versions); a PR from an outside contributor unless a rule says
  otherwise ([C-4](06-ci-and-security.md#c-4--fork-pull-requests-and-authorization));
  anything matched by a guard at any level.
- **Rules come from the base branch or R-9**, never from the PR
  ([D-7](README.md#key-decisions)).
- **Per head SHA.** A push withdraws eligibility until the new run
  completes. When the PR's author replies `[wrong]` to an Important
  finding, that alone does not make the PR eligible.
- **Shadow first** ([P-7](README.md#principles), [P-9](README.md#principles)).
  Every rule starts by recording its verdict without acting on it. The
  harvest compares "would have merged" with what then happened: people
  asked for changes, people raised findings the bot missed
  ([O-1](10-metrics.md#o-1--what-is-measured)), or the change was reverted.
  A rule starts acting through a merged change, after its shadow numbers
  have been reviewed in the console ([Q-24](#open)).
- **Audit.** The run record keeps the verdict, the rule, the rules SHA and
  the guards checked ([A-6](02-architecture.md#a-6--run-record)); the
  console lists every decision.

In order, each step one change that passes typecheck and tests:

| # | Step | Done when |
|---|---|---|
| 1 | Rule and guard schema; evaluator as pure code in `core` | Fixtures for each condition and each guard; a guard at any level blocks; a PR touching a never-eligible file is never eligible |
| 2 | Verdict in the run record, shadow only | Recorded on every run, published nowhere; changes nothing on the PR |
| 3 | Shadow outcomes in the harvest, per-PR record and report | Each "would have merged" PR on a fixture timeline is matched with what followed: change requests, people's findings, revert |
| 4 | Verdict published on the PR | The check of the head states it when the operator turns that on |
| 5 | The PR state job: `review/human`, and the merge under a rule with `mode: act` | A rule switched to acting causes a merge; a push before the merge withdraws it; an ordinary PR gets `review/human` when CI and the bots are done and loses it on a push |

Guards already exist (R-9 step 2): `guards.yaml` at the organization, central
per-repository and repository levels, the schema and the merge in
`src/core/guards.ts` (`mergeGuards`, `matchGuards`), and the review records
which guards match a PR in `02-deterministic.json`. Step 1 adds the rules
and the evaluator that uses them.

As built (step 1, `src/core/automerge.ts`): rules in `automerge.yaml` at the
three levels (Q-72); `evaluateAutoMerge` gives a verdict per head SHA from
blockers that hold for every rule (never-eligible files, Q-75; any matching
guard; the review's result and CI, Q-73) and each rule's conditions
(paths, file and line limits, authors, labels, outside
contributors, Q-74). It names the rule that would merge, every rule's
failed conditions, the guards checked and matched, and unreadable files.

As built (step 2): the review loads the rules and guards of every level
from the base branch and the rules repository before any skip, and when
it completes the check it computes the verdict for that head and stores
it in the run record as `run.autoMerge` (Q-76). Nothing is published: the
check, the review and the comments are as without rules. The review is
told the agent directory's path in the repository (`--agent-dir-path`,
passed by the action) and reads extra never-eligible globs from
`reviewBot.autoMerge.neverEligible` in `settings.json`; GitHub's
`author_association` decides who is an outside contributor (Q-74).

As built (step 3): the harvest's per-PR record has `autoMerge`: the
verdicts, the first eligible one and what followed it (people's change
requests and threads, pushes, a revert read from GitHub's cross-reference
of a revert PR), and whether it stayed clean; a PR a rule would have
merged is read again for 14 days after it ended. The Loop A report has
per rule the ended PRs it would have merged, clean or not, and the open
ones (Q-77).

As built (step 4): with `reviewBot.autoMerge.publish`
in `settings.json` (off by default; the base branch's YAML cannot set it)
the check's summary states the verdict for its head SHA, the rule and
mode, and the guards checked (Q-78).

As built (step 5, `src/core/pr-state.ts`, `src/core/commit-authors.ts`,
`src/ci/pr-state.ts`, `workflows/review-bot-state.yml`): `review-bot
pr-state` reads each PR the event names (or every open one) and decides
from its current head alone, so repeated, late and lost events do no harm.

- **To people** (`review/human`, name configurable): the PR is open and not
  a draft; CI passed on this head (all of it unless checks are named, Q-104); `ai-review/<name>`
  exists and every `ai-review/*` check is completed, whatever its
  conclusion (Q-103); no unresolved thread that a bot opened as Important.
  Removed when any of these stops being true, so on every push. The states
  `review/bots` and `review/author` and the round cap are not needed for
  this and not built.
- **To its merge**: a rule with `mode: act` passes, no blocker or guard
  holds, no check on the head failed (named or not) and nobody requested
  changes. The job approves that head, then merges it (Q-102, Q-105). Such
  a PR gets no `review/human`. When it stops qualifying before it merged,
  auto-merge is turned off and the approval withdrawn.
- **Rules that need the review** (all but `withoutReview` ones) also need
  every `ai-review/*` check to be `success` and to state `eligible` for
  this very head, so publishing must be on. The job evaluates the rule
  again itself, with the PR's current labels, threads and guards.
- **Rules that need no review** (`withoutReview: true`, Q-101) are judged
  by this job alone, from GitHub's API.
- **Which checks**: `state.require` in `.review/review-bot.yaml`, else
  `ci.require` there, else the workflow's input, else the same two keys in
  `settings.json`, else `all` (Q-104). `off` is passed over. With `required`
  on a branch that requires nothing, nothing has passed: no label, no merge.
- Rules, guards and `.review/review-bot.yaml` are read at the base branch's
  current tip, the central ones as in R-9.

Steps 1 to 3 implemented 2026-12-02 (branch `claude/r10-automerge`, on R-9
merged with master), and step 4's bot side; tested with fakes, fixture
timelines and pi's scripted provider only. The choices are Q-72 to Q-78,
H-86, and the "As built" notes in [02-architecture.md](02-architecture.md)
(A-5, A-6), [10-metrics.md](10-metrics.md) (O-1) and
[09-process-integration.md](09-process-integration.md) (I-5). Step 5
implemented 2026-12-30, tested with a scripted GitHub only. Not built: the
console
listing every decision (R-8); a rule switched to acting after its shadow
numbers are reviewed (Q-24: a merged change setting `mode: act` is the
mechanism, but no threshold is enforced); label and size conditions in
guards (they are rule conditions); hand-written reverts and missed
findings in the shadow outcomes (Q-77); verdicts in the gate's own records
(Q-76).

Exit: one rule acts on the pilot after a shadow period in which no PR it
would have merged was later changed at a person's request or reverted.

Status 2026-12-02: the exit is not met and cannot be checked offline. It
needs rules in `automerge.yaml` on the pilot with the CI wait on (a
verdict needs required CI to have passed, Q-73), a shadow period whose
report shows no PR a rule would have merged being changed at a person's
request or reverted, a merged change switching the rule to `mode: act`,
publishing turned on (for a rule that needs the review), and the PR state
workflow installed. Offline, a rule's verdict is computed and
recorded on every run, nothing is published by default, and the shadow
outcomes reach the per-PR record and the report.

## Deferred on purpose

**R-D.** Known techniques, listed so nobody rediscovers them, and not to be
started before R-3 data shows the need ([P-9](README.md#principles)).

| Idea | Source | Notes |
|---|---|---|
| Risk tiers: fewer/cheaper steps for small or low-risk diffs | Cloudflare | Largest reported lever; needs our own cost distribution first |
| Role tiering: cheap model for triage/docs, strong for coordination | Cloudflare, agentrun | Role map already supports it |
| Prompt caching of the shared prefix | Cloudflare, Greptile | `context.md` is already a shared, stable prefix by design |
| Cheap pre-filter choosing which files the strong model reads | Greptile | |
| Multiple passes with shuffled diff order + majority vote | Cursor Bugbot (early version) | Costly; they later moved away from it |
| Embedding-based clustering of feedback | Greptile | Only if L-4 grouping is the bottleneck |
| Codebase index / dependency graph | Greptile, CodeRabbit | Agentic search first |
| Reviewer model family different from the author's | Greptile | Their own measured gain was small (2–3 points) |
| Sandboxed execution: probes, `go test`, dynamic testing | RP T3, Greptile | Needs a real sandbox and changes the trust model; the point at which Pi Durable is worth revisiting |
| Provider failover / circuit breakers | Cloudflare | Operational maturity, not needed for pilots |

## Open questions

### Decided (2026-11-15)

| ID | Question | Decision |
|---|---|---|
| Q-1 | Bot identity | Support both a GitHub App and the Actions token; no personal access tokens ([C-5](06-ci-and-security.md#c-5--credentials-and-identity)) |
| Q-2 | Fork PRs | In scope and the main path. Automatic review for maintainers only; others by maintainer label ([C-4](06-ci-and-security.md#c-4--fork-pull-requests-and-authorization)) |
| Q-3 | Where records live | Review job uploads an artifact only; the scheduled harvest job writes to a per-organization reports repository, with object storage as an alternative ([A-7](02-architecture.md#a-7--store)) |
| Q-4 | One repository or many | Design for many, deploy to one or two |
| Q-5 | Languages | Go first (first two repositories); TypeScript, Java, Python later |
| Q-6 | Model provider | OpenRouter to start ([C-6](06-ci-and-security.md#c-6--model-provider)) |
| Q-7 | Who approves learn-job PRs | Code owners of the changed file |
| Q-8 | Posting `unverified` findings | Decide from R-4 eval data. Both choices exist since R-4 step 3 (`post`, the default, or `summary`), so an eval can compare them ([S-5](03-review-pipeline.md#s-5--verify)) |
| Q-9 | Resolving threads | The bot replies and resolves its own thread when it verifies the finding as fixed; it never resolves anything else ([S-7](03-review-pipeline.md#s-7--publish)) |
| Q-10 | Authorization label | Configurable: the label name and whether it is removed on the contributor's next push or persists for the PR. Defaults: `ai-review/approved`, removed on each push |
| Q-11 | Defining "caught" under model variance | Not encoded in the bot. Replay reports every run and a mechanical diff; judging and the accept/reject decision happen outside the bot ([E-0](05-evaluation.md#e-0--what-is-in-the-bot-and-what-is-not)) |
| Q-12 | Learn job and agent-context tuner | Build the learn job; expose the harvested data so the tuner can be added later |
| Q-13 | Acceptable models and upstream providers | Owners decide per organization, and enforce it on the provider side (an OpenRouter key can be restricted to specific models). The role→model map is plain configuration because it will change often ([C-6](06-ci-and-security.md#c-6--model-provider)) |
| Q-14 | A PR's `.gitignore` hiding files from the reviewer's search | Never allowed. No file in the PR changes what the reviewer can see or how the bot behaves; the search tools ignore the snapshot's ignore files, and a PR's changes to such files are reviewed like any other change ([C-3](06-ci-and-security.md#c-3--trust-model)) |
| Q-15 | How the extension is loaded | Both: the package is loaded by path for `/review-bot`, in CI and interactively, and the command passes the extension to each role session in-process |
| Q-16 | Cost of timed-out steps | Mark the step `usageComplete: false` and report how many there were; no estimate. Totals can be reported with and without such steps if needed ([A-6](02-architecture.md#a-6--run-record)) |
| Q-17 | When CI fails and the bot's check completes *skipped*, how does the review-process state workflow keep the PR away from people? (decided 2026-12-11) | No gap to raise: the review process does not move forward while CI fails. CI must pass before the LLM review, so the PR never reaches `review/human`, the process's last step. `ci.onFailure: skip` stays the default ([I-5](09-process-integration.md#i-5--gaps-this-exposes-in-review-process-to-raise-there)) |
| Q-18 | Which event is the "human-approval request" for timings? (decided 2026-12-11) | The first `review/human` label only (its name configurable). A review request to a person before it is not the hand-over: the timings are there to find bottlenecks between the process's steps. Built 2026-12-11: the fallback to the first review request is gone ([O-1](10-metrics.md#o-1--what-is-measured)) |
| Q-19 | Should pure process timings be computed by the harvest job or read from `review-metrics`? (decided 2026-12-11) | The harvest job, with its own definitions. This project does not depend on review-process's tools, which may have their own ([O-3](10-metrics.md#o-3--relation-to-review-metrics)). The harvest job itself moves out (Q-99) |
| Q-20 | Where the bot's settings live (decided 2026-11-22) | The `reviewBot` key of the agent directory's `settings.json`: pi keeps and exposes unknown keys ([F-7](01-foundation-pi.md#f-7--configuration-follows-pi)) |
| Q-21 | Where does an ACP agent without ACP usage reports (bob) record its tokens and cost: which log or file, in what format, and is the cost billed or estimated? (decided 2026-12-11) | As built: not in its log but in its SQLite store `~/.bob/db/bob.db`: table `tasks`, one row per ACP session, `env.workspace` the session's working directory, `costs` `{cost, contextTokens}`; no input/output token split; `cost` taken as US dollars and never billed (Q-27). The bot reads it after each ACP step whose definition says `"usage": "bob"` (Q-93, Q-94). Whether a CI container's `HOME` keeps the store until the step ends is left open. Not locked down further: revisit if the agents in use, or how they keep records, change |
| Q-22 | May knowledge come from an organization rules repository as well as the reviewed repository? (decided 2026-12-01) | Yes. A rules repository per organization, changed only by a merged PR; the console edits rules by opening PRs there and stores none itself. Read at a SHA recorded in the run record. P-10 and D-6 amended, D-20 added ([R-9](#r-9--central-rules)) |
| Q-25 | Is the console a static site built from the reports repository, or a served application ([R-8](#r-8--review-console))? (decided 2026-12-11) | Static in this project; a served, dynamic console will be a project of its own. As built (R-8): static pages, an artifact by default and GitHub Pages on opt-in (Q-81); no editing (Q-82) |
| Q-27 | Is bob's `cost` in `bob.db` US dollars, and is it what IBM bills? (decided 2026-12-02) | Take it as US dollars. bob bills in its own credits, and its billing says nothing more, so the figure is an estimate and never marked billed. It becomes the step's `costUsd`, so it counts toward the run's spend cap and dollar totals; the record keeps it in `usage.agent` too, with `unit: "usd"` and `billed: false` |
| Q-29 | Does a partial eval run (deadline reached, a step not run) count? (decided 2026-12-11) | As built: it is a failed run. Its findings are discarded, so it hits nothing, but it counts in every denominator and in cost ([E-3](05-evaluation.md#e-3--metrics)) |
| Q-30 | Does a Nit at an expected Important issue's place count as an Important hit? (decided 2026-12-11) | No, as built: it counts for known-bad hit only. It is a mistake in the model's judgement of severity, and the report flags it as one: *Important as Nit*, issue-runs of expected Important issues hit by Nit findings only, in the headline, per expected issue and per run (built 2026-12-11, [E-3](05-evaluation.md#e-3--metrics)) |
| Q-31 | Should a replay also cover later rounds (incremental scope, re-checks of earlier findings)? (decided 2026-12-11) | No, as built: every replay starts from the beginning, a first-round full review with the bot's earlier comments hidden; rounds are measured online only ([E-4](05-evaluation.md#e-4--replay-harness)) |
| Q-35 | Are rounds to pass and timings over merged PRs only? (decided 2026-12-11) | Yes, as built; closed-unmerged PRs are in every other number ([Aggregates](10-metrics.md#aggregates)) |
| Q-40 | Does "nothing to fix" ignore Pre-existing findings? (decided 2026-12-11) | Yes, as built. A PR need not fix problems it did not bring; those go to tickets ([Aggregates](10-metrics.md#aggregates)) |
| Q-41 | How does a re-review notice that the base was merged in? (decided 2026-12-11) | As built, good enough: from the diffs alone: any change since the last review that is not a change of the PR's own diff makes the round full. A revert to base content also does; a base change that only removes lines from a file the PR changes is missed ([S-1](03-review-pipeline.md#s-1--intake)) |
| Q-48 | Which `REVIEW.md` lines may the learn job call prune candidates ([L-6](04-learning-loop.md#l-6--pruning)), and over what window? (decided 2026-12-11) | As built, because it is a report only: list items not cited by any published finding in the last 90 days of data (`--prune-days`), outside the sections that prevent or frame findings, and none while the store's runs are shorter than the window. No line is ever removed for being uncited: a rule on a critical path can go untouched for a year and still matter to the rare PR that changes it. People review the candidates and remove lines themselves |
| Q-75 | Which files make a PR never eligible (R-10)? (decided 2026-12-11) | `.github/**` (workflows, actions, `CODEOWNERS` there), `.review/**` (bot settings, guards, rules, vendored guidelines), any `REVIEW.md`, `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md` or `CODEOWNERS`, the agent directory's path when the review is told it, the operator's extra globs (`reviewBot.autoMerge.neverEligible`), and on the rules repository `org/` and `repos/`. Matched against new and old names. Not `.pi/**` (removed 2026-12-11): the bot never loads a PR's `.pi/` ([C-3](06-ci-and-security.md#c-3--trust-model)), so it is the developers' own pi configuration, which the bot neither reads nor ties its rules to |
| Q-93 | Once bob's records are read, is the step's usage complete, and does its cost count anywhere? (decided 2026-12-03) | As built, and done: bob gives nothing more. Its cost is the step's `costUsd` (Q-27, `costIsBilled: false`) and counts toward the run's spend cap, reports and dollar totals; `usageComplete` stays false because bob gives no token counts, so the OpenMetrics cost series, which counts only complete steps, leaves it out. `contextTokens` (the largest context) is recorded beside it, not as input tokens ([R-7](#r-7--scale-out-each-item-eval-gated) step 2) |
| Q-94 | When does the usage post-processor run, and which records are the step's? (decided 2026-12-11) | **As built:** after every ACP step whose definition names one, unless the agent reported both a cost and a model over ACP; the step's session is every `tasks` row whose `env.workspace` is that step's own `acp-workspace-*` directory, so concurrent sessions do not mix. Whether a CI container's `HOME` keeps bob's store until the step ends is left open (Q-21). Not locked down further: revisit if the agents in use, or how they keep records, change |
| Q-97 | Can ACP agents be a pi provider package, configured in `settings.json` ([F-7](01-foundation-pi.md#f-7--configuration-follows-pi))? (decided 2026-12-11) | **As built:** not as a provider: pi 1.5.2's `streamSimple` gets no read roots and never sees an ACP agent's own tools, so the agent could not be confined (C-3a). They are defined in `reviewBot.acpAgents` in `settings.json` instead, `env` only as `$NAME` references, and run through the bot's ACP step. Revisit if pi's provider API gains a working directory and a tool hook. Not locked down further: revisit if the agents in use, or how they keep records, change |
| Q-99 | Is harvesting part of review-bot? (decided 2026-12-11) | No. review-bot publishes what is needed (its run records, its check and its comments) and may provide tools to fetch them. Harvesting and everything that runs it (schedules, workflows, storage, reports, the metrics export, the console and their infrastructure) goes to a separate project with a dynamic UI, storage and metric pull jobs, so review-bot stays a standalone reviewer. Weekly reports alone are not enough: a dynamic dashboard over current data is wanted, weekly reports at most one view of it. The design here (R-3's harvest, [R-8](#r-8--review-console), [10-metrics.md](10-metrics.md), [A-7](02-architecture.md#a-7--store)) stays until that project takes it over, as a change of its own, which amends Q-3, D-13 and D-17. Open questions on harvest, metrics and the console are answered there (Q-100) |
| — | Built-in review guidance | None; knowledge comes from the repository ([A-5](02-architecture.md#a-5--knowledge-sources)) |
| — | Approval flow (state labels, human review requests) | Its rules live in review-process; the application that carries them out lives here, as a job apart from the review (amended 2026-12-30, [I-1](09-process-integration.md#i-1--what-lives-where)) |

### Open

From 2026-12-01 a choice made while implementing, where the owner might
have chosen differently, is listed here too. Its "Leaning" starts with
**As built:** and describes what the code does now, which stays the answer
until the owner decides otherwise.

Grouped by topic, so each group can be answered on its own.

#### Boundary with the harvest project

What stays in review-bot once harvesting moves out ([Q-99](#open-questions)).

| ID | Question | Leaning |
|---|---|---|
| Q-100 | What does review-bot keep, and what do its own features read, once harvesting moves out? The learn job (R-5, R-6) clusters outcomes from the harvested store, and R-10's shadow period (Q-24, Q-77) is judged on what followed a verdict, both harvest data | Keep publishing the run record as today (Q-3) and offer the fetch tools as commands of review-bot; the learn job reads outcomes from wherever the harvest project keeps them, through a documented format (the shared report envelope), so review-bot depends on the format, not on the project. To settle before the move |

#### Review pipeline

Rounds, re-checks and reconciling with earlier comments ([S-1](03-review-pipeline.md#s-1--intake) to [S-7](03-review-pipeline.md#s-7--publish)).

| ID | Question | Leaning |
|---|---|---|
| Q-42 | When is a new finding the bot's own earlier finding raised again ([S-6](03-review-pipeline.md#s-6--reconcile))? | **As built:** its anchor overlaps the current lines of one of the bot's earlier threads, whatever the thread's state, and the tag is the same (or the thread's tag cannot be read). Checked before verification, also against a thread the re-check then finds fixed. Category is not compared, since the marker does not carry it |
| Q-43 | Who may choose where unverified findings go, and is "drop" a choice ([S-5](03-review-pipeline.md#s-5--verify))? | **As built:** the operator (`settings.json`, flag) and eval variants, not the base branch's YAML; choices `post` (default) and `summary`, no `drop`, since P-7 drops only on proof. A summary-only finding counts as `published` in the record, the metrics and the eval |
| Q-44 | Should the bot reply "Still open" on every round while its finding stays open, and re-check it with a model each time ([S-6](03-review-pipeline.md#s-6--reconcile))? | **As built:** yes: each round with new commits re-checks every open thread without an outcome reply (one verifier step each, unless the same fingerprint is found again) and replies to each one still open, so a long PR gathers a reply per round. The summary lists them too |
| Q-95 | How is a second reviewer, such as the security pass, configured ([S-4](03-review-pipeline.md#s-4--review))? | **As built:** a generated copy of the reference workflow per name, off unless `REVIEW_BOT_<NAME>` is `true`, with its own variables for models, thinking, providers, agent directory, spend cap and job limit falling back to the main ones. Its focus is the repository's `.review/reviewer-<name>.md` only, not the central rules or the agent directory; without the file the run is skipped as not onboarded. The harvest workflows are not generated: a second harvest run per reviewer |
| Q-96 | Should a second reviewer leave alone what the main reviewer already raised? | **As built:** the main reviewer's comments are someone else's to it: the context says not to repeat them, and only the Nit line rule is mechanical (H-54), so an Important finding the main reviewer also raised can be posted twice, once per check |

#### Evaluation

The offline replay ([E-3](05-evaluation.md#e-3--metrics), [E-4](05-evaluation.md#e-4--replay-harness)).

| ID | Question | Leaning |
|---|---|---|
| Q-28 | How close must a finding be to count? The eval's hit and production's missed finding use different rules | **As built:** an eval hit needs line overlap with the expected issue, no tolerance ([E-3](05-evaluation.md#e-3--metrics)); a human thread is not "missed" when a bot finding is on the same file within 3 lines, compared at the comment's original lines ([O-1](10-metrics.md#o-1--what-is-measured)) |
| Q-32 | Should eval replays (`eval`, `learn validate`) offer the dependency source cache by default? | Replays only. A production review always has one: the CI prepare job's `go mod download` for the head's `go.mod`, or locally the machine's Go module cache unless `--no-modcache`. **As built:** a replay has none unless `--modcache <dir>` is given, so it does not depend on the machine, but it then reviews with less than production has: claims about library code cannot be checked against the source. An alternative: prepare a cache per case from the case's `go.mod` and `go.sum` as the prepare job does, which pins the content but needs the network ([E-4](05-evaluation.md#e-4--replay-harness)) |
| Q-33 | Where does a case's knowledge come from: a recorded knowledge SHA, or the case's base tree? | **As built:** the base tree (D-7); a knowledge version under test is a directory in a variant, not a git ref ([E-2](05-evaluation.md#e-2--corpus)). Central rules (R-9) likewise: a variant's `rules` directory with the commit it holds, applied to every case; a run record's rules commit is not replayed by itself |

#### Harvest and metrics

What the harvest job computes per PR and per week ([O-1](10-metrics.md#o-1--what-is-measured), [Aggregates](10-metrics.md#aggregates)). Moves to the harvest project with the rest of harvesting ([Q-99](#open-questions)); answered there, kept here until then.

| ID | Question | Leaning |
|---|---|---|
| Q-34 | Which week does a PR count in, and are open PRs in any week? | **As built:** the ISO week (Monday, UTC) of its merge or close; open PRs are in no week, only in an "open now" count ([Aggregates](10-metrics.md#aggregates)) |
| Q-36 | Whose `[wrong]` / `[intentional]` / `[not-worth-it]` replies count in the report's outcome shares? | **As built:** everyone's, the PR author's and bots' included, over findings with an outcome; L-8's maintainer-only rule applies to the learn job only ([Aggregates](10-metrics.md#aggregates)) |
| Q-37 | What says a thread "led to a change"? | **As built:** GitHub's `isOutdated`, so any edit of the commented lines counts, also one unrelated to the comment ([O-1](10-metrics.md#o-1--what-is-measured), [L-2](04-learning-loop.md#l-2--signals)) |
| Q-38 | Is a run that only replied to threads a round? | **As built:** it counts as a run that published but not as a round ([O-1](10-metrics.md#o-1--what-is-measured)) |
| Q-39 | When did the author push next, with no push event in GitHub's timeline? | **As built:** the earliest of a force push, a commit dated after the bot's review (a date the author sets), and a run record of a newer head: an estimate ([O-1](10-metrics.md#per-pr-timings)) |

#### Metrics export

The OpenMetrics file and OTLP push ([O-5](10-metrics.md#o-5--prometheus-series)). Moves to the harvest project with the rest of harvesting ([Q-99](#open-questions)); answered there, kept here until then.

| ID | Question | Leaning |
|---|---|---|
| Q-26 | Which delivery does the metrics export ([O-5](10-metrics.md#o-5--prometheus-series)) use first: OTLP push to Prometheus' OTLP receiver, a Pushgateway, or an OpenMetrics text file in the store? | Built 2026-12-02 (R-7 step 1): the text file (`review-bot metrics`, `harvest --metrics-out`, the action's `metrics` input) and an OTLP/HTTP JSON push from `review-bot metrics --otlp`; no Pushgateway. The text file: no credential and no egress, a pure function of the store that tests can pin, and the same series any push sends; something that already reads the reports repository serves or collects it. OTLP next, as O-2 point 4 plans, where an owner runs a receiver with `--web.enable-otlp-receiver`. A Pushgateway only where one already exists |
| Q-90 | Where do the harvest-health gauges come from, with no clock in the store ([O-5](10-metrics.md#as-built-r-7-step-1))? | **As built:** only from `harvest --metrics-out`, from that run's own times; `review-bot metrics` alone writes none. With them the file changes on every harvest, so the reports repository gets a commit per harvest. "Last success" is written only when this run succeeded, since the store keeps no earlier one |
| Q-91 | How exact is the OpenMetrics file to O-5's counts? | **As built:** `status` has 8 values (24 with `tag`, O-5 says 27); per-run series count gate records too; no timestamps and no `_created` samples, so a scraper's time is the sample time and Prometheus cannot tell a rewrite from a reset ([O-5](10-metrics.md#as-built-r-7-step-1)) |
| Q-92 | Should the harvest workflow push OTLP, not only write the file? | **As built:** no. The push is `review-bot metrics --otlp` (https only, headers from `OTEL_EXPORTER_OTLP_HEADERS`); the action and workflows only write the file, so no receiver credential enters a workflow until an owner adds one ([O-2](10-metrics.md#o-2--how-the-numbers-are-collected) point 4) |

#### Learning

The learn job: clusters, drafts, validation and learn PRs ([R-5](#r-5--learning), [L-4](04-learning-loop.md#l-4--proposing-reviewmd-changes) to [L-8](04-learning-loop.md#l-8--guardrails)).

| ID | Question | Leaning |
|---|---|---|
| Q-45 | What makes findings "the same kind of comment" for L-4's clusters? | **As built:** the same outcome, category, first cited rule (`ruleRefs[0]`, normalized as a heading; later refs are ignored) and location pattern, which is the path's first directory and its kind of file (`pkg/**/*.go`, `pkg/**/*_test.go`, `*.md` at the root). Missed issues by pattern alone. A finer pattern (the full directory) would rarely reach 3 PRs; a `learner` may merge or split groups later ([L-4](04-learning-loop.md#l-4--proposing-reviewmd-changes)) |
| Q-46 | Which outcomes count towards the 3-PR threshold ([L-8](04-learning-loop.md#l-8--guardrails))? | **As built:** a reply prefix only when a maintainer wrote it (the PR's author included, when a maintainer); a `fixed` whoever decided it (the bot's "Verified fixed", any resolver), since the code change is the evidence; `unlabelled` like a reply. Every missed issue counts: the store does not keep a human thread's author role |
| Q-47 | Which outcomes does a learn run select: "since the last run" (L-4 step 1) or a window? | **As built:** all of the store, or those decided from `--since`; a weekly job selecting only one week would rarely reach 3 PRs. A proposal is not repeated because of L-8's duplicate check, not because its outcomes were seen before |
| Q-49 | How is a finding's free-text `ruleRefs` entry matched to a `REVIEW.md` line? | **As built:** `<file>: <heading>`, the heading compared like A-5's parsed headings (case, emphasis, punctuation ignored); a trailing number picks the heading's n-th top-level item (`Focus on 1`, `Focus on #1`); 16 or more characters may match the start of an item's text. Other files are counted per file; the rest are listed as unmatched. Only the root `REVIEW.md` |
| Q-50 | Where does a reviewed repository's learn report issue live, and what happens when people close it? | **As built:** in the reports repository, one per reviewed repository and reviewer, posted by a job with only `issues: write` there; nothing is written to a reviewed repository until learn PRs are switched on. A closed issue is still edited and stays closed. Owners who do not watch the reports repository do not see it; opening it in each reviewed repository would need `issues: write` there |
| Q-51 | How large may a learner's `REVIEW.md` edit be, and what does it act on? | **As built:** one list item, added at the end of a named section (a new section at the end of the file when none has that name), or one existing item replaced or deleted, named by its text; one line of at most 300 characters. The root `REVIEW.md` only. A merge or split of clusters by the learner (L-4 step 2) is not built |
| Q-52 | How is the `learner` configured, and when is a cluster drafted again? | **As built:** by `learn draft --model` (or `--script`), not `reviewBot.roles` in `settings.json`; at most 3 drafts per run and 0.50 USD per draft by default. A cluster with a stored proposal is not drafted again unless the stored one was `refused` (no valid edit: a timeout, no submission); a `declined` one (the learner saw no change to make) stays until someone deletes its file |
| Q-53 | When does a replay validate a learn proposal (L-4 step 6)? | **As built:** a "Don't flag" kind passes only if the edited `REVIEW.md` produces none of the cluster's findings in any reviewed run (same fingerprint or overlapping lines; a demotion may leave a Nit) while the baseline produced at least one, and no `fixed` finding of the same runs that the baseline found is lost; a "Focus on" passes when each missed issue is found in more than half the candidate's runs. Nothing to compare (the baseline produced none, no lines, no reviewed run) is `inconclusive`, which is not a pass. Missed issues are compared at the human comment's lines |
| Q-54 | Where does validation by replay run? | **As built:** on a workstation (or a job the owner builds like the review job), with `learn validate`, as `eval` does; not in the learn workflow, because a replay runs the pipeline on PR content with a model key and must never share a job with a token that can write. The proposal file with its verdict is then committed to the reports repository. Cases are the source PRs at the reviewed head, their base resolved through `gh` |
| Q-55 | What keeps a learn proposal from coming back, and what is the review budget ([L-8](04-learning-loop.md#l-8--guardrails))? | **As built:** a hidden marker with the cluster's id in the PR body; any `agent/review-learn` PR or issue carrying it, open, merged or closed, whoever wrote it, stops the proposal for good (so a person can veto one with a labelled issue). A cluster whose findings change keeps its id. The budget is 2 open learn PRs of the bot per repository (`--max-open`, `REVIEW_BOT_LEARN_MAX_OPEN`); the rest wait for the next run |
| Q-56 | Which proposals may become PRs? | **As built:** only drafted ones whose replay passed with a real model, against the same `REVIEW.md` the default branch has now; `inconclusive`, `fail` and scripted replays never. The validation runs on a workstation and its proposal file is committed to the reports repository, where the `propose` job reads it (Q-54) |
| Q-57 | How is the learn App's `contents: write` kept to `agent/*` branches (C-5, L-8)? | **As built:** by the code only: it pushes nothing but `agent/review-learn/<id>` and updates `REVIEW.md` there from the blob it read. An installation token cannot be limited to branches, so an owner who wants it enforced adds a ruleset protecting the default branch from the App |
| Q-70 | When is a lesson the same in two repositories (L-3 level 5)? | **As built:** clusters with the same outcome, category and place (first directory and kind of file), each at the threshold in its own repository and with a `REVIEW.md` action; missed issues at the same place likewise. The cited rule is not compared, since each repository cites its own `REVIEW.md`, so two different rules on the same kind of code can be grouped. Fixed clusters and check candidates are never shared lessons: a check is per repository. The report lists them and names `org/REVIEW.md` of the rules repository (`--rules-repo`); nothing drafts one by itself |
| Q-71 | Which learn proposals go to the rules repository, and under which budget (R-9, L-3 level 5)? | **As built:** those drafted with `learn draft --target org\|repo`, and, with `--from-github --rules-repo`, those of a repository that has no `REVIEW.md` of its own but a central one. A proposal is drafted from one repository's cluster even for `org/REVIEW.md`; validation replays that repository's PRs only, and the PR says the line applies to every repository. A shared lesson (Q-70) is not drafted as such. The budget (2 open) is counted per repository a PR is opened on, so the rules repository has its own; "already proposed" looks in both repositories. The learn App needs write access to the rules repository |
| Q-98 | What does the comparison with an independent review compare ([L-7](04-learning-loop.md#l-7--teaching-and-interviewing-outside-the-bot))? | **As built:** inline comments only, matched by file and overlapping lines (no tolerance unless `--tolerance` is given, like the eval's hit), one to one, the same tag first; summaries, replies and summary-only Pre-existing items are not compared, and a comment whose first word is not a tag is `untagged` |

#### Checks

Saved detectors promoted to checks ([R-6](#r-6--promotion-to-checks), [L-5](04-learning-loop.md#l-5--promotion-to-a-deterministic-check)).

| ID | Question | Leaning |
|---|---|---|
| Q-58 | What makes a saved codemode script a detector rather than a one-off search (R-6)? | **As built:** read from its source and nested calls, never run: only `grep`, `find` and `ls` calls, every tool call with one object literal of literal arguments, and at least one `grep` with a literal pattern over a directory (a path with no file extension) or the whole tree. Reading a named file, grepping a named file, or building a pattern at run time makes it a one-off; a cut, redacted or failed script is not replayable. A script that loops over a literal list of patterns is a one-off by this rule |
| Q-59 | What are a check candidate's must-not-flag fixtures, and when does a check hold on one (L-5 step 2)? | **As built:** the flagged file at the PR's newest later reviewed head; a finding fixed after the bot's last review has none. A check holds there when it reports no line whose text (whitespace collapsed) is one of the flagged lines, so other instances left in the same file do not count against it. Reading the merge commit from GitHub would cover more cases |
| Q-60 | When does a saved detector script "hold" (R-6 item 1)? | **As built:** replayed without a model on every must-flag case's tree and its must-not-flag case's tree, it reports every flagged line, at least one must-not-flag case exists, and it reports no flagged line there. One miss, or one fixed version still reported, and it does not hold. One-off and unreplayable scripts are not replayed. Replays run on a workstation (`learn checks --replay`), not in CI |
| Q-61 | What does a promoted check look like (L-5 step 1)? | **As built:** a POSIX shell script under `.review/checks/<id>/` (`find` and `grep -E`, exit 1 on a hit, prints the number of files checked, never scans `.review/`), with `must-flag/` and `must-not-flag/` copies of the history's files (a dot directory, so Go and most linters skip them) and `test.sh`. Built only from a detector with one search whose pattern is in the subset ripgrep, `grep -E` and JavaScript read alike (no backslash classes, no quantifier after a quantifier such as lazy `+?`), and whose path is a plain directory; anything else is refused, never rewritten. Enabling a linter rule, an AST rule (`ast-grep`, `semgrep`) or a Go program, which L-5 prefers, needs a model or per-language knowledge and is not built |
| Q-62 | Which `REVIEW.md` line does a check replace (L-5 step 5)? | **As built:** the item the cluster's first cited rule names (`Focus on 1`), deleted only when that matches the default branch's `REVIEW.md` and deletes mechanically. A rule naming a whole section, another file, or nothing: no line is deleted and the PR says why |
| Q-63 | Does a check PR also add the check to CI ("adding the check to CI and to the local check command", L-5 step 5)? | **As built:** no: the PR adds `.review/checks/<id>/` and removes the `REVIEW.md` line, and its description gives the command to add (`sh .review/checks/<id>/test.sh && sh .review/checks/<id>/check.sh`). Editing `.github/workflows/` needs the App's `workflows` permission and each repository's check command differs; the learn job's PRs never write `.github/`. Merging before wiring it in removes the line with no check in its place, which the PR warns about. Check PRs share the review budget and come after `REVIEW.md` proposals |

#### Central rules

The organization's rules repository ([R-9](#r-9--central-rules)).

| ID | Question | Leaning |
|---|---|---|
| Q-64 | What does a rules repository hold, and how is it laid out (R-9)? | **As built:** `org/` and `repos/<name>/` (the reviewed repository's name without the owner, one rules repository per organization); in each, only `REVIEW.md`, `<name>-guidelines.md` and `guards.yaml`, nothing in subdirectories. No central `AGENTS.md` (it describes one codebase) and no central bot settings: the operator's agent directory, which can already come from an organization repository (`agent-dir-repo`), holds those. Per-area central files (`repos/<name>/pkg/REVIEW.md`) are not read |
| Q-65 | How do central `REVIEW.md` files combine with the repository's own in what is parsed mechanically (R-9)? | **As built:** like area files ([A-5](02-architecture.md#a-5--knowledge-sources)): every level's "Skip these paths" applies, so a repository cannot un-skip what the organization skips, and a nit is posted only while every cap still has room, so the strictest cap holds. "The repository wins on conflict" holds for the text the reviewer reads, which comes in order with that instruction. The alternative, the repository's own cap and skip list replacing the central ones, would let a repository raise the organization's cap |
| Q-66 | Does a central `REVIEW.md` onboard a repository that has none of its own (A-5 "No `REVIEW.md` → no review")? | **As built:** `repos/<name>/REVIEW.md` does: it is that repository's file, kept centrally. `org/REVIEW.md` alone does not, or every repository the workflow is installed in would be reviewed before its owners wrote anything (RP Phase 2 and 3) |
| Q-67 | What is a guard, and what happens to a guard file that cannot be read (R-9 for R-10)? | **As built:** `guards.yaml` holds `guards:`, a list of `{id, reason, paths, authors, repos}`; a guard matches when every condition it sets matches (a list matches on any entry; `paths` in `REVIEW.md`'s glob dialect over every changed path, new and old names; `repos` by name or `owner/name`), and a guard with no condition matches every PR. There is no key to disable, lift or narrow one, and an unknown key makes the file invalid. A file that is not YAML or not this schema holds as one guard on every PR until it is fixed (fail closed), so a typo in a guard file stops auto-merge rather than lifting the guard. Labels, sizes and other conditions belong to R-10's rules |
| Q-68 | Where and with which token are the central rules fetched, and how do they reach the review (R-9, C-5)? | **As built:** in the gate job, after the gate decides to review (no fetch on sweeps and skips), in a container of its own with a second App token, `contents: read` on the rules repository alone; without the App, the gate's `GITHUB_TOKEN`, which reads only a public rules repository. The rules repository is named within the reviewed repository's owner (`REVIEW_BOT_RULES_REPO` is a name, so the App token can be scoped to it). The copy goes to the review job as an artifact of its own, not inside the agent directory as the knowledge prototype does, so it does not pass through the setup job and needs no agent directory |
| Q-69 | At which commit are the central rules read (R-9 "read at a recorded SHA")? | **As built:** the rules repository's default branch head when the gate runs, recorded in `rules.json` and the run record, or a commit pinned with `REVIEW_BOT_RULES_REF`. Head means a merged rule applies to the next review without touching every repository; pinning means a change needs a variable update. Nothing checks that the default branch only takes reviewed PRs: that is the rules repository's branch protection (D-20) |

#### Auto-merge

Rules, guards and verdicts ([R-10](#r-10--auto-merge-rules)).

| ID | Question | Leaning |
|---|---|---|
| Q-23 | Who approves and merges an eligible PR ([R-10](#r-10--auto-merge-rules))? | Decided 2026-12-30: this repository's PR state job does both (R-10 step 5). It merges by GitHub auto-merge where that can be used and by itself where it cannot (Q-102), and approves what it merges (Q-105). The review itself still never approves (P-8) |
| Q-24 | What must a rule's shadow period show before the rule may act? | Decided per rule from R-3 data. At minimum, enough PRs that would have merged, none of which people later changed or reverted, and no missed findings on them |
| Q-72 | Where do auto-merge rules live, how do levels combine, and what must a rule limit (R-10)? | **As built:** `automerge.yaml` at the same three levels as guards (rules repository `org/` and `repos/<name>/`, the repository's `.review/automerge.yaml` on the base branch). Every level's rules apply, so a repository can add a rule for itself, bounded by the organization's guards; a rule passes when all of its conditions hold. A rule must set at least one of paths, authors, labels and the size limits, in any combination (Q-106). A file that cannot be read contributes no rule (fewer PRs eligible), and its error is in the verdict. `mode: act` marks a rule that may act; the default is `shadow`. When both an `act` and a `shadow` rule pass, the `act` one is named |
| Q-73 | Which review results stop every rule (R-10 "conditions on the review result")? | **As built:** the check not completed `success` (skipped, partial or failed), any Important finding published this round (inline or, with `unverified: summary`, in the summary), any `Needs human:` note, any open thread (the bot's earlier findings not verified fixed this round, and people's review threads not marked resolved), and required CI not `passed` as the gate saw it. So a repository without a CI wait (`ci.require` off, `not-required`) has no eligible PR, nor does a local run. A `deps`-labelled PR the bot skips as dependency-only is never eligible either: a rule for such PRs needs the deps-only skip off, or `withoutReview` (Q-101) |
| Q-74 | Who is an outside contributor for R-10 (C-4)? | **As built:** an author whose GitHub `author_association` is not `OWNER`, `MEMBER` or `COLLABORATOR`, or whose association is not known. `MEMBER` counts as inside although an organization member may lack write access to the repository; the gate's permission check is not passed to the review. Bots such as Dependabot are usually outside, so a rule for them sets `outsideContributors: true` and names them in `authors` |
| Q-76 | When is a verdict recorded (R-10 step 2 "on every run")? | **As built:** on every run of the review job, skips and failures included, when at least one `automerge.yaml` was read (a repository with no rules gets no verdict field). It is computed when the check is completed, so it sees the final conclusion, the findings as published and the rechecks. The gate's own records (not authorized, CI failed, superseded) have no verdict: the gate loads no rules, and those PRs are not eligible anyway |
| Q-77 | What counts as "what followed" a would-have-merged verdict (R-10 step 3), and for how long is it watched? | **As built:** after the first eligible verdict of the PR (its run's end): reviews requesting changes by people other than the author, review threads people opened (bots' are not counted), new heads pushed, and a revert, which is a merged PR of the same repository whose title starts `Revert "` and whose body starts `Reverts <owner/name>#<n>` (GitHub's revert button; a hand-written revert is missed). Clean means no change request, no person's thread and no revert; pushes alone do not make it unclean, since the author may push for any reason. The harvest reads such a PR again for 14 days after it ended; a later revert is missed. "Missed findings" (O-1) are not compared to the verdict time |
| Q-78 | How is the verdict published (R-10 step 4, "a check run, or the output of the existing check")? | **As built:** in the existing `ai-review/<name>` check's summary, a block of `- key: value` lines ending it, only when the operator sets `reviewBot.autoMerge.publish` (off by default). Not a second check run: one check per head already exists, its identity is the one the PR state job trusts, and a new head's check supersedes it. Every verdict is published once on, shadow ones and not eligible ones included, and the PR state job checks `mode: act` itself, from the rule on the base branch. The summary passes through the inert-Markdown filter like the rest; reasons are capped at five, and control characters in them (a file name may hold a line break) become spaces, so no PR can write a line of the block |
| Q-101 | Can a rule merge a PR that no model reviewed (R-10 step 5)? Dependabot's PRs are usually not reviewed: its author has no write access, and a bump may be skipped as dependency-only | **As built** (conditions loosened by Q-106): only a rule that says `withoutReview: true`, with any conditions. It drops one condition, that the review completed `success`. The job then also checks: with `authors`, every commit is authored by a listed account, committed by GitHub (`web-flow`) or a listed account, and signed with a signature GitHub verified; and CI really ran: every named check, or with `all` at least one (*skipped* does not count). A review that is running is waited for, and any open thread stops it |
| Q-102 | How does the job merge when GitHub auto-merge cannot be used? | Decided 2026-12-30: the job merges itself. GitHub accepts auto-merge only on a PR that cannot merge yet, and a rule passes only once CI has, so where nothing else is required, or once the job's approval has met a required review (cass-operator), auto-merge is refused. **As built:** auto-merge while the branch still waits for required checks and the repository allows auto-merge; else a direct merge naming the head SHA, which GitHub refuses if the head moved. Without the repository setting the job waits for the branch's checks and then merges. Squash where allowed, else merge commit (`state.mergeMethod`); rebase is not offered, since it records no text. The commit's text names the rule and the head. That text is also how the job knows its own auto-merge requests; it never touches a person's, and turns its own off when a new head is not eligible, because GitHub leaves auto-merge on when someone with write access pushes |
| Q-103 | Does a PR whose review was skipped or could not complete go to people? | **As built:** yes. *Skipped* and *neutral* mean the bots will do no more for that head (author not authorized, dependency-only, opt-out label, run failed), and only a person can move the PR on. A review skipped because CI failed does not, since CI is judged on its own (Q-17). A check that never reported does not either, and the job's summary says so (but see Q-107) |
| Q-104 | Which CI must be green, without a list to maintain? | Decided 2026-12-30: `all`, for `state.require` (its default) and `ci.require`. **As built:** every check run, commit status and workflow run on the head must have finished and passed (*skipped* and *neutral* pass), and the branch's required checks are waited for even before they report. Left out: `ai-review/*` and review-bot's own workflows, which would wait for themselves; an app's check suite with no check in it (SonarQube leaves one queued for ever on cass-operator); a `pull_request_target` run that could not start, which GitHub does not count against the PR either (its jobs count when they run). A workflow run twice on one head counts by its newest run, so a re-run flake is green again. A PR no CI runs for still goes to people once the bots are done, and is never merged by a rule. Limits: a check that first reports after all others finished is not waited for, unless the branch requires it; a workflow a path filter left out is not missed |
| Q-105 | Does the bot approve what a rule merges? | Decided 2026-12-30: yes, so that a branch requiring one approval does not stop a rule; as other products do (Claude Approvals, Qodo). **As built:** the job submits an approving review as its `GITHUB_TOKEN` for the head it checked, right before the merge or auto-merge. The review's text names the rule and says that no person looked. The job dismisses it when the PR no longer qualifies (push, failed check, change request, guard, rule back in shadow). One withdrawn on a head, by the job or a person, is not given again on that head, so a person can stop a merge by dismissing it. Where the branch needs a code owner or a second approval, the approval is withdrawn and the PR goes to people: a bot cannot be a code owner, and it does not stand in for one of two people. It needs the repository setting "Allow GitHub Actions to create and approve pull requests"; without it nothing merges and the reason names the setting. An approval without a merge is not offered |
| Q-106 | Does the bot limit what kind of change a rule may let in? | Decided 2026-12-30: no. A rule is its conditions, so that later, more complex rules are not held back by the first one. Removed: `dependencyBump` (a list of file names, which `paths` says), and for `withoutReview` the requirement of bot authors, of `go.mod` and `go.sum` only, and of only `require`, `go` and `toolchain` lines in `go.mod` (a bump sometimes needs a `replace`). Kept: at least one condition per rule, so that an empty one does not match every PR; `authors` holds for the commits too under `withoutReview`, since anyone with write access can push to a bot's branch; guards and the never-eligible files (Q-75). What a rule trusts is its maintainers' decision (H-89) |
| Q-107 | Who hears of a PR that a `withoutReview` rule cannot merge, where no review ever reports? | Decided 2026-12-30: people do. An organization's Actions policy can keep the review from starting for Dependabot (seen on cass-operator), so a bump with a conflict stayed open without a label. A missing `ai-review/<name>` check is not waited for when such a rule lists the PR's author in `authors`, or the PR meets all of a rule's conditions; a rule without `authors` says nothing of a PR it does not match. CI must have passed: a PR with no CI and no review yet may just have been pushed |

#### Review console

The static console ([R-8](#r-8--review-console)). Moves to the harvest project with the rest of harvesting ([Q-99](#open-questions)); answered there, kept here until then.

| ID | Question | Leaning |
|---|---|---|
| Q-79 | What does the console show beyond the Loop A report (R-8)? | **As built:** per repository, the report's JSON as it is; per PR, its metrics record, outcome counts, every run (gate records included) with cost, conclusion, findings published by tag, models and auto-merge verdict, every finding with its status (dropped ones too, with the reason) and outcome, and a timeline built from those records: ready, runs, first bot review, verdicts, "a rule would have merged it", decided outcomes, hand-over to people, merge or close. No login, no comment text beyond the one-line reasons the outcome records already hold (O-4). A PR with run records but no metrics record yet is shown with state `unknown`. All PRs are shown whatever `--since` says; `--since` limits only the report's weeks |
| Q-80 | What may the console's pages do (R-8, H-51)? | **As built:** plain HTML with inline style only: no script (so no sorting, filtering or search), no image, no form, and a Content-Security-Policy that forbids everything else. Every string is escaped; the only links are between the console's own pages, built from the checked repository name and PR number. There is no link to GitHub at all, not even to a PR or thread built from checked parts as the learn report has: a reader copies `owner/name` and the PR number. Every number of the report is also listed raw under "All numbers" (`data-field` = its JSON path), so none is lost to formatting |
| Q-81 | How is the console published, and how is a private store kept private (R-8, C-7)? | **As built:** the reports repository's workflow builds it after each harvest and by hand, and keeps it as an artifact for 14 days, readable by whoever can read that repository's Actions. GitHub Pages is off by default; `REVIEW_BOT_CONSOLE_PAGES=public` publishes it only while the repository is public, `=private` only while it is private, as the owner's statement that its Pages site is access-controlled (GitHub Enterprise Cloud). The workflow cannot check the site's visibility itself. No other host is supported |
| Q-82 | Can rules be edited from the console (R-8, R-9 "the console edits a rule by opening a PR")? | **As built:** no. A static site cannot open a PR without a token in the browser or a server holding one, and either would be a write path outside the reviewed workflow. Rules change by a PR to the rules repository written by a person; the console only shows them. A served console (Q-25) could add an editor that opens PRs with the person's own GitHub login |
