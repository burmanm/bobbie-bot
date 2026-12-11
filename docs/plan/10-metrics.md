# 10 — Operational metrics

What the bot costs, how much it says, how much of it lands, and how it
changes the time a PR takes. [E-3](05-evaluation.md#e-3--metrics) defines
the quality numbers for replay and the outcome shares; this file defines
the full set of production metrics, where each number comes from, and how
it leaves GitHub.

Measured from the first live run ([P-9](README.md#principles)), not
optimized until the numbers show where to look.

**Moving out** ([Q-99](07-roadmap.md#open-questions), decided 2026-12-11).
Harvesting, the store, the reports, the export and the console go to a
separate project with a dynamic UI, storage and metric pull jobs.
review-bot keeps publishing what they need (run records, its check, its
comments) and may provide tools to fetch it. This file stays as that
project's starting design until it takes it over.

## O-1 — What is measured

Three levels. Each metric names its source; "record" is the run record
([A-6](02-architecture.md#a-6--run-record)), "harvest" is the harvest job
reading GitHub after the fact.

### Per run

| Metric | Source |
|---|---|
| Cost: billed or estimated, per step and total; `usageComplete` count | record |
| Tokens in / out / cached per step | record |
| Wall time per stage and total | record |
| Queue time: head push → review job start, split into waiting for CI ([C-9](06-ci-and-security.md#c-9--waiting-for-ci)) and waiting for a runner | record (CI wait), Actions jobs API (runner wait) |
| Findings proposed, by tag | record |
| Findings rejected inside the bot, by reason: grounding failed, refuted by the verifier, duplicate, over the nit cap | record (`status`, `statusReason`) |
| Findings published, by tag; questions; needs-human notes | record |
| Round number, scope (full / incremental), served models, skip reason | record |

### Per PR (computed when the PR closes, and refreshed while open)

| Metric | Definition | Source |
|---|---|---|
| Bot runs | Runs that published, and runs in total including skipped and failed | records |
| Rounds | Bot reviews that published, i.e. how often the author and the bot went back and forth | records |
| Cost | Sum over all runs of the PR | records |
| Bot comments | Inline findings published, by tag; thread replies | records |
| Important findings | Published Important findings, and how many ended `fixed` | records + harvest |
| Rejected by people | Published findings answered `[wrong]`, `[intentional]`, `[not-worth-it]` ([L-2](04-learning-loop.md#l-2--signals)), each counted separately | harvest |
| Unlabelled | Published findings resolved with no prefix and no change | harvest |
| Human comments | Review threads started by people (not by any bot), and how many of those led to a code change | harvest |
| Missed findings | Human threads that led to a change where the bot had no finding at that location ([L-2](04-learning-loop.md#l-2--signals) "missed issue"); later, escaped bugs from `Follow-up to: #N` | harvest |

"Rejected" therefore has two meanings and they are never added together:
*rejected inside the bot* (per run, before anything is posted) measures
the verifier and grounding; *rejected by people* (per PR) measures noise
that got through.

As built (R-3 step 3, `src/core/pr-metrics.ts`): the harvest writes
`metrics/pr-<N>.json` per PR, next to its outcomes, in the shared report
envelope (`kind: "pr-metrics"`). Where the table leaves a choice:

- *Runs that published*: the run posted anything (review, inline comment,
  reply). Runs in total are split into published, skipped (check
  `skipped`, gate records included), failed (`neutral`, nothing posted)
  and quiet (`success`, nothing posted).
- *Rounds*: the bot's reviews on the PR's timeline that a run record lists;
  a run that only replied is not a round.
- *Cost*: steps with incomplete usage (an ACP agent that reports none, a
  timed-out call) add 0, so the record keeps their count and
  `complete: false`; the sum is then a lower bound, and `billed` is false.
- *Human comments*: threads whose root is not by a Bot; "led to a change"
  is GitHub's `isOutdated`, the same signal as a finding's `fixed`.
- *Missed findings*: a changed human thread with no finding the bot
  published on the same file within 3 lines (a file-level comment: in the
  file). The human comment's original lines are compared with the
  finding's lines at the head the bot reviewed, so a large edit between
  the two can shift them. A miss where the bot had proposed a finding and
  dropped it (verifier, grounding, cap) is marked `droppedNearby`. Escaped
  bugs from `Follow-up to: #N` are not read yet.
- The record also lists the runs' served models and method-skill hashes,
  for the aggregates' breakdown. No login is stored (O-4).
- *Auto-merge shadow* ([R-10](07-roadmap.md#r-10--auto-merge-rules) step
  3, Q-77): when a run recorded an eligibility verdict, the record counts
  the verdicts, and for the first eligible one (the time a rule would have
  merged the PR) what followed: reviews by people other than the author
  requesting changes, review threads people opened, new heads pushed, and
  a revert (a merged PR of GitHub's revert button, `Reverts <repo>#<n>`).
  *Clean* is none of the first two and no revert. The harvest reads such
  a PR again for 14 days after it ended to see a revert. The report lists,
  per rule, the ended PRs it would have merged, how many were clean and
  which were not.

### Per PR, timings

Built from the PR's timeline. The **human-approval request** is the moment
the review process hands the PR to people, the last step of the process:
the first time the `review/human` label is applied, and nothing else. A
review request to a person before it is not the hand-over, and the timings
are there to find bottlenecks between the steps
([Q-18](07-roadmap.md#open-questions)). The label's name is configurable.

| Metric | From → to |
|---|---|
| Time to first bot review | PR ready for review (opened, or `ready_for_review` for drafts) → first published bot review |
| Bot phase | First bot review → human-approval request |
| Time to human request | PR ready for review → human-approval request |
| Author turnaround per round | Bot review → the author's next push |
| Human review | Human-approval request → merge. Also: → first human review, and the number of times the PR went back to the author after it |
| Total | PR ready for review → merge or close |

A PR that is closed without merging keeps its timings up to the close and
is reported separately. Time a PR spends as draft is excluded.

As built: the timeline is read with the threads (GraphQL `timelineItems`).
*Ready* is the creation time, or the first ready-for-review of a PR opened
as draft. The human-approval request is the first `review/human` label
(`--human-label`, `REVIEW_BOT_HUMAN_LABEL`); without one the PR has no
human-approval request and no timings that start there. GitHub has no push event outside force pushes, so the
author's next push is the earliest of a force push, a commit dated after the
bot's review (the author sets that date), and a run record of another head
first seen after it: an estimate. *Went back to the author* counts reviews
by people other than the author that request changes after the request.
Human review time is set only for a merged PR. Per-run runner queue time
(Actions jobs API) is not read yet.

### Aggregates

Per repository and per week: medians and p90 of the above, outcome shares
([E-3](05-evaluation.md#e-3--metrics)), cost per PR and per published
Important finding, share of PRs where the bot found nothing to fix, missed
findings per PR. Broken down by served model and by method-skill hash, so a
model change or a method change shows up as a step in the series.

As built (R-3 step 4, `src/core/report.ts`, `review-bot report`): the
report is computed from the stored metrics and outcome records alone, as
JSON in the shared envelope (`kind: "report"`) and Markdown rendered from
it. Where the text above leaves a choice:

- *Week*: the ISO week (Monday, UTC) of the PR's merge or close. Open PRs
  are in no week, since their numbers still change; they appear only as an
  "open now" count of PRs, published findings and open threads. `--since`
  starts at the Monday of its week, so the first week is whole.
- *Medians and p90*: nearest rank, so each is an observed value.
- *Rounds to pass* and *timings*: merged PRs only. Closed-unmerged PRs
  are counted and are in every other number. Author turnaround has one
  value per round.
- *Outcome shares*: of the published findings with an outcome, so the five
  add to 1; findings still open when the PR ended are counted, in no
  share. Every actor counts; L-8's maintainer-only rule is for the learn
  job's thresholds.
- *Cost per PR* is the mean over the week's PRs, with p50 and p90 in the
  JSON; *per Important* is the week's cost over its published Important
  findings. A cost that includes steps with no usage is shown as a lower
  bound (`≥`).
- *Nothing to fix*: a PR the bot reviewed (at least one round) with no
  published Important or Nit finding; pre-existing findings are not the
  PR's to fix.
- *By model, by method*: O-5's per-PR keys. A PR's served models,
  reviewer and verifier together, are one key (`a+b`); its method hash is
  `mixed` when its runs had several.
- *Text*: model ids, hashes and missed-finding paths (from PR threads) are
  shown only as code spans (H-51). Outcome reasons are not in the report.
- `generatedAt` is the newest stored record's, not the clock's, so
  rebuilding from the same store gives the same bytes.

## O-2 — How the numbers are collected

Four ways were considered.

| Option | For | Against |
|---|---|---|
| **A. Pull, in the harvest job** — read run-record artifacts and the PR timeline from the GitHub API, compute, store | No new credentials or infrastructure; deterministic; can be recomputed for history whenever a definition changes or a metric is added; sees outcomes and human timings, which only exist after the review | Artifacts expire (90 days by default); API rate limits on large backfills |
| B. Push from the review job to a metrics endpoint (OTLP, Prometheus push gateway, a vendor) | Real-time | Puts a second credential and an egress path into the job that already holds the model key and runs on fork PRs ([C-3](06-ci-and-security.md#c-3--trust-model)), against [D-13](README.md#key-decisions). Sees only its own run: no outcomes, no human timings |
| C. Job summary and check-run output | Already exists ([C-8](06-ci-and-security.md#c-8--observability)) | Human-readable only; nothing to aggregate |
| D. GitHub Actions API alone (workflow and job durations) | Gives runner queue time | Knows nothing about findings or the PR's process timeline |

**Decision ([D-17](README.md#key-decisions)): A, with D as one of its
inputs and an optional export at the end.**

1. **Review job** — unchanged. Everything per run goes in the run record,
   which leaves the job only as a workflow artifact
   ([A-7](02-architecture.md#a-7--store)). New record fields: CI wait and
   queue timestamps ([A-6](02-architecture.md#a-6--run-record)).
2. **Harvest job** (scheduled, and on PR close) collects:
   - run-record artifacts since its last run;
   - for each PR touched: timeline events (labels, review requests,
     `ready_for_review`, merge, close), reviews, review threads and their
     replies, and pushes;
   - from the Actions jobs API: queue and run times of the review jobs.
   It computes the per-run and per-PR metrics of O-1 and writes one
   **metrics record per PR** to the store next to the run records and
   outcomes. A per-PR record is rewritten each time the PR changes, until
   it is closed.
3. **Reports.** Aggregates are computed from the store, not kept as
   separate state. The weekly report (the learn job's report issue,
   [L-4](04-learning-loop.md#l-4--proposing-reviewmd-changes)) carries the
   headline table. For the default store, a reports repository, the
   records are plain JSON files that any notebook or dashboard can read.
4. **Optional export.** A `MetricsSink` interface, called by the harvest
   job only, after the store write: OpenTelemetry (OTLP) metrics first,
   since most backends accept it. The sink's credential lives only in the
   harvest workflow, which runs on the default branch and never touches PR
   content. The store remains the source of truth; a failed export is
   retried on the next harvest, and the metrics can be rebuilt from the
   store at any time. The series, their names and labels are in
   [O-5](#o-5--prometheus-series); which delivery comes first is
   [Q-26](07-roadmap.md#open). As built (R-7 step 1): an OpenMetrics file
   and an OTLP/HTTP push, both from the store ([O-5 "As built"](#as-built-r-7-step-1)).

Retention: run records older than artifact retention survive only in the
store, so a harvest gap longer than 90 days loses per-run detail (not the
GitHub-side timeline, which can be re-read). The harvest interval is
therefore daily.

## O-3 — Relation to `review-metrics`

The review process already has a process-metrics tool, `review-metrics`
([I-4](09-process-integration.md#i-4--inputs-available-from-review-process)).
The harvest job computes every timing itself, the pure process ones (time
to human request, human review time) included, and does not depend on
review-process's tools ([Q-19](07-roadmap.md#open-questions), decided
2026-12-11). The bot-side numbers (bot phase, rounds, cost per PR) are only
meaningful next to them. Two different definitions of "review wait" would
still be worse than one, so:

- the definitions of the shared timings follow `review-metrics` and are
  changed there first ([I-5](09-process-integration.md#i-5--gaps-this-exposes-in-review-process-to-raise-there));
- the per-PR metrics record uses the review process's shared report
  envelope, so `review-metrics` can read it instead of recomputing.

## O-4 — What these numbers are not

- **Not a quality score.** Fewer findings is not better and more is not
  worse; the `fixed` share and missed findings are the quality signals,
  and the eval set ([E-5](05-evaluation.md#e-5--acceptance-procedure)) is
  what accepts a change.
- **Not a gate.** No metric blocks a PR or changes the bot's behaviour
  automatically. Cost limits are safety limits, configured separately.
- **Not per person.** Timings are reported per repository and PR, never
  ranked by author or reviewer.

## O-5 — Prometheus series

How the O-1 metrics look in Prometheus, whichever way they get there
(O-2 point 4, [Q-26](07-roadmap.md#open)). Names follow Prometheus'
naming and instrumentation practices and its OpenTelemetry guide; the
OTel names are chosen so that the default OTLP translation gives the same
names. No exporter exists yet: this is the contract the `MetricsSink`
step builds to.

### Source and time

- **Recomputed from the store on each export.** Every series is computed
  from the stored per-PR metrics records, outcomes and run records
  (O-2 point 3). The exporter keeps no state of its own; the store stays
  the source of truth.
- **Counters are cumulative totals over the stored history.** While
  records are only added they only grow. A rewrite can lower one: a
  backfill with `harvest --pr`, a definition change that rewrites closed
  PRs' records, a late reply that moves an outcome, a closed PR that is
  reopened. Prometheus reads a drop as a counter reset, so `rate()` and
  `increase()` over that point overstate. That is accepted: such rewrites
  are rare, and the report ([R-3](07-roadmap.md#r-3--measurement) step 4)
  is exact.
- **The sample time is the export time, not the event time.** A PR merged
  in week 47 and harvested in week 48 adds to the counter in week 48.
  Questions about event time ("PRs merged in week 47", "median bot phase
  in November") are answered by the store and the report, not by
  Prometheus. Prometheus answers "what is the trend, and did something
  just change".
- **One exporter per store.** Two exporters of the same store (the
  reviewed repository's harvest and the reports repository's) would write
  the same series with different values. Only the harvest that commits
  the store exports.

### Naming

| Rule | Applied |
|---|---|
| One-word application prefix, snake_case | `review_bot_` |
| Base units, plural unit suffix last | `_seconds`; ratios as 0–1 (`_ratio`), never percent |
| Counters end in `_total` | after the unit: `review_bot_cost_usd_total` |
| Unix times | `_timestamp_seconds` |
| Metadata | `_info`, value 1 |
| No procedurally generated names | one fixed list, below |
| Currency | Prometheus defines no base unit for money, so the currency is spelled out: `_usd`. USD because that is what providers bill (A-6) |

OTel instrument names are the Prometheus name without the unit and type
suffixes, with dots between word groups, since the translation turns dots
into underscores: `review_bot.run.duration` with unit `s` becomes
`review_bot_run_duration_seconds`; `review_bot.runs` with unit `{run}`, a
monotonic cumulative Sum, becomes `review_bot_runs_total`. Counts use a
curly-brace unit (`{run}`, `{finding}`, `{token}`), which the translation
drops. Cost keeps `usd` in the name, with unit `{USD}`:
`review_bot.cost_usd` becomes `review_bot_cost_usd_total`. Durations and
timestamps use unit `s`. Temporality is cumulative.

### Labels

| Label | Values | On |
|---|---|---|
| `repo` | `owner/name` | every series |
| `reviewer` | `<name>` of `ai-review/<name>` (C-2) | every series |
| `result` | `published`, `skipped`, `failed`, `quiet` (O-1 "As built") | runs |
| `role` | `reviewer`, `verifier`, `learner` | steps, cost, tokens |
| `model` | served model; see below | per-run and some per-PR series |
| `method` | method-skill hash, first 12 hex digits; see below | some per-PR series |
| `billed` | `true`, `false` | cost |
| `usage` | `complete`, `incomplete` | steps, per-PR cost |
| `kind` | `input`, `output`, `cache_read`, `cache_write` | tokens |
| `tag` | `important`, `nit`, `pre-existing` | findings, outcomes |
| `status` | the finding's final status ([A-3](02-architecture.md#a-3--finding)), with `refuted` split into `refuted-grounding` and `refuted-verifier` by code | findings |
| `outcome` | `fixed`, `wrong`, `intentional`, `not-worth-it`, `unlabelled`, `none` (thread still open at close) | outcomes |
| `actor_role` | `maintainer`, `contributor`, `bot`, `none` | outcomes |
| `state` | `merged`, `closed` | per-PR series |
| `changed`, `dropped_nearby` | `true`, `false` | human threads, missed findings |
| `version` | the bot's version | build info |

`repo` and `reviewer` are labels, not resource attributes: one harvest
exports many repositories, and Prometheus keeps resource attributes in
`target_info` without promoting them. The resource identifies the
exporter only: `service.name` `review-bot-harvest`, `service.namespace`
the organization, `service.instance.id` the reports repository (or
`workstation`), so Prometheus sets `job` and `instance` from them.

**Never labels:** a PR number, run id, any login, file path, fingerprint,
commit SHA, `REVIEW.md` heading, or any text (titles, reasons, skip
reasons, `statusReason`). They are unbounded, some are personal (O-4), and
some come from the PR. `le`, `quantile`, `job` and `instance` are not
used by the bot. Label values come only from the enumerations above, the
repository and reviewer names the store already validated, served model
ids and hashes, never from free text.

**`model` and `method`.**

- On per-run series, `model` is the step's served model; a step with
  several (a fallback inside one step) is `multiple`, none is `unknown`.
- On per-PR series (outcomes included), `model` is the PR's served
  models, reviewer and verifier together, sorted and joined with `+`: the
  configuration that reviewed it. `method` is the PR's method-skill hash
  when its runs share one, else `mixed`. The report
  ([R-3](07-roadmap.md#r-3--measurement) step 4) groups by the same keys.
- Each is capped at 10 values per repository and reviewer: the 9 seen most
  recently in the store, the rest folded into `other`. A model or method
  that ages out moves its totals into `other`, so the sum over values is
  unchanged.

**Cardinality budget.** Fixed enumerations are exported with 0 for every
combination known in advance; `model` and `method` add only combinations
that occur. Per repository and reviewer, with *m* models and *h* method
hashes in use (each ≤ 10):

| Series | Fixed combinations | With model/method |
|---|---|---|
| `runs_total` | 4 | — |
| `steps_total`, `cost_usd_total`, `tokens_total` | 6, 6, 12 | × *m* |
| `findings_total` | 3 × 9 = 27 | — |
| `finding_outcomes_total` | 3 × 6 × 4 = 72 | × *m* × *h* |
| `prs_closed_total`, `missed_findings_total` | 2, 2 | × *m* × *h* |
| Histograms (buckets + `_sum` + `_count`) | at most 16 per label set | — |
| Everything else | < 30 | — |

With 2 models and 2 hashes in use that is about 750 series per
repository and reviewer, half of them histogram buckets; a family of 20
repositories stays near 15,000, and native histograms shrink the bucket
part. Histograms carry no `model` or `method`:
the bucket count multiplies everything, and the breakdown by model and
method is the report's job (O-1 "Aggregates").

### Series

Per run, counted when a run record is stored (O-1 "Per run"):

| Series | Type | Labels | From |
|---|---|---|---|
| `review_bot_runs_total` | counter | `result` | records |
| `review_bot_steps_total` | counter | `role`, `model`, `usage` | step `usageComplete` |
| `review_bot_cost_usd_total` | counter | `role`, `model`, `billed` | step `usage.costUsd`; incomplete steps add 0, so read it with `steps_total{usage="incomplete"}` |
| `review_bot_tokens_total` | counter | `role`, `model`, `kind` | step usage |
| `review_bot_run_duration_seconds` | histogram | `result` | `metrics.wallMs` |
| `review_bot_ci_wait_seconds` | histogram | — | `waiting.headSeenAt` → `ciCompletedAt` |
| `review_bot_queue_wait_seconds` | histogram | — | `ciCompletedAt` (else `headSeenAt`) → `reviewStartedAt` |
| `review_bot_findings_total` | counter | `tag`, `status` | every finding of the record: proposed is the sum over `status`, rejected inside the bot by reason is `status` ≠ `published`, published is `status="published"` |
| `review_bot_questions_total` | counter | — | `questions` |
| `review_bot_needs_human_total` | counter | — | `needsHuman` |

Per PR, counted when the PR closes (merged or closed), from its metrics
record and outcomes (O-1 "Per PR"); open PRs only in the gauge:

| Series | Type | Labels | From |
|---|---|---|---|
| `review_bot_prs_closed_total` | counter | `state`, `model`, `method` | `state` |
| `review_bot_prs_open` | gauge | — | records with `state: open` |
| `review_bot_pr_rounds` | histogram | `state` | `rounds` |
| `review_bot_pr_cost_usd` | histogram | `usage` | `cost.usd`; `usage` from `cost.complete` |
| `review_bot_finding_outcomes_total` | counter | `tag`, `outcome`, `actor_role`, `model`, `method` | outcomes |
| `review_bot_human_threads_total` | counter | `changed` | `humanThreads` |
| `review_bot_missed_findings_total` | counter | `dropped_nearby`, `model`, `method` | `missed` |
| `review_bot_pr_time_to_first_bot_review_seconds` | histogram | `state` | timings |
| `review_bot_pr_bot_phase_seconds` | histogram | `state` | timings |
| `review_bot_pr_time_to_human_request_seconds` | histogram | `state` | timings |
| `review_bot_pr_author_turnaround_seconds` | histogram | — | timings; one observation per round |
| `review_bot_pr_human_review_seconds` | histogram | — | timings; merged PRs only |
| `review_bot_pr_time_to_first_human_review_seconds` | histogram | `state` | timings |
| `review_bot_pr_total_seconds` | histogram | `state` | timings |
| `review_bot_pr_back_to_author_total` | counter | — | `backToAuthor` |

A timing the PR does not have (no human-approval request, say) is not
observed; the histogram's `_count` then says how many PRs had it.

Harvest health, from the run that exports (Prometheus' batch-job advice:
last success, last completion and duration as gauges):

| Series | Type | Labels |
|---|---|---|
| `review_bot_harvest_last_success_timestamp_seconds` | gauge | `repo`, `reviewer` |
| `review_bot_harvest_last_run_timestamp_seconds` | gauge | `repo`, `reviewer` |
| `review_bot_harvest_duration_seconds` | gauge | `repo`, `reviewer` |
| `review_bot_harvest_refused_artifacts` | gauge, last run | `repo`, `reviewer` |
| `review_bot_harvest_errors` | gauge, last run | `repo`, `reviewer` |
| `review_bot_build_info` | gauge, 1 | `version` |

The alert that matters is `time() - review_bot_harvest_last_success_timestamp_seconds`
past a few days: a gap longer than artifact retention loses per-run
detail (O-2).

### Histograms

Native histograms (OTel exponential histograms) where the receiver
accepts them: no bucket choice, and they aggregate. Otherwise classic
histograms with these upper bounds:

| Histograms | Bounds |
|---|---|
| PR timings, CI and queue wait | 60, 300, 900, 1800, 3600, 7200, 14400, 28800, 86400, 172800, 345600, 604800, 1209600 s (1 minute to 2 weeks) |
| Run duration | 30, 60, 120, 300, 600, 900, 1200, 1800, 2700, 3600 s |
| Per-PR cost | 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20 USD |
| Rounds | 1, 2, 3, 4, 5, 7, 10 |

No summaries: they cannot be aggregated across repositories.

### Delivery constraints

From the Prometheus OTLP receiver (`--web.enable-otlp-receiver`,
`/api/v1/otlp/v1/metrics`, default `UnderscoreEscapingWithSuffixes`):

- Cumulative temporality only; delta is behind a feature flag.
- A pushed sample takes the point's `time_unix_nano` as its timestamp,
  and out-of-order ingestion accepts only a window of minutes. That is
  why the sample time is the export time: event times days old do not
  fit.
- The start time of every cumulative point is the earliest stored
  record's time, the same on each export, so a recomputation is not read
  as a reset.

Prometheus' own advice for batch jobs is the Pushgateway; a file in the
store needs no credential at all. [Q-26](07-roadmap.md#open) picks the
first.

### As built (R-7 step 1)

`src/core/metrics-export.ts` (pure), `src/metrics/sink.ts`,
`review-bot metrics`. The families above are computed from the store's run
records, per-PR metrics records and outcomes, and rendered two ways:

- **OpenMetrics text** (Q-26's first delivery): `review-bot metrics --store
  <dir> [--out <file>]`, or `harvest --metrics-out <file>` right after the
  store write, or the action's `metrics: true`, which writes
  `.metrics/<name>.prom` inside the store (a GitHub owner cannot start with
  a dot). No timestamps and no `_created` samples; the same store gives the
  same bytes, and an unchanged file is not rewritten.
- **OTLP/HTTP JSON**: `review-bot metrics --otlp <https URL>`, headers from
  `OTEL_EXPORTER_OTLP_HEADERS`. Cumulative, monotonic sums for counters,
  explicit-bucket histograms with the bounds above, start time the earliest
  stored record's, time the export's. A failed or partly rejected push exits
  1 and changes nothing in the store. The action does not push: that needs
  the receiver's credential in the harvest workflow ([Q-92](07-roadmap.md#open)).
- **Choices**: `status` has 8 values (the 7 statuses with `refuted` split),
  so 24 combinations with `tag`, not 27. A run's `result` and the PR
  series follow the per-PR record's definitions. A model id outside
  letters, digits and `._:/@+-` is `invalid`; a step with none, or a PR
  with no method hash, is `unknown`. Each of the three label spaces (a
  step's model, a PR's model key, a PR's method) is capped on its own.
  Harvest-health gauges need the harvest run's own times, which the store
  does not keep: they are written only by `harvest --metrics-out`, and
  then the file changes on every harvest ([Q-90](07-roadmap.md#open),
  [Q-91](07-roadmap.md#open)).
