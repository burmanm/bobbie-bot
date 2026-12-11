# 04 — Learning loop

The bot's part of the review process's feedback loops (RP §5.3 and §6,
Loops A and C). It improves review in three ways, in increasing order of
value:

1. It stops saying things people do not want.
2. It starts applying things people do want.
3. It moves recurring model findings into deterministic checks, so the model
   is no longer needed for them ([P-2](README.md#principles)).

The destination of every lesson is something the repository already owns —
lint configuration, a CI check, `REVIEW.md`, `AGENTS.md`, or the shared
guidelines. The bot keeps **no private knowledge format**.

None of the surveyed products documents a concrete rule for step 3; that
part is our own design and the most experimental section of the plan.

## L-1 — Shape of the loop

```
published findings ─▶ harvest outcomes ─▶ cluster ─▶ propose change ─▶ validate by replay ─▶ PR ─▶ code owner merges
        ▲                                                                                              │
        └────────────────────── next reviews read the changed files ◀──────────────────────────────────┘
```

Two scheduled jobs, both offline ([D-9](README.md#key-decisions)):

- **harvest** — deterministic, frequent (daily, and on PR close).
- **learn** — infrequent (weekly or monthly). Its deterministic part
  always runs and updates a report issue; its drafting part uses a model
  and is optional ([L-4](#l-4--proposing-reviewmd-changes)). Its only
  outputs are that report and pull requests ([P-6](README.md#principles)).

As built (R-5 step 3): the learn job's report runs weekly from the
reports repository (`workflows/review-bot-learn.yml`). The report issue of
each reviewed repository lives in the reports repository, one per
repository and reviewer, found by a hidden marker on a Bot-authored issue
labelled `agent/review-learn`, and edited in place
([Q-50](07-roadmap.md#open)). It carries the learn report, the learn PRs'
acceptance (L-8) and the Loop A report; the same files are committed under
`review-bot-learn/` as the exported data.

Both are **maintenance agents** in the sense of RP `04-maintenance-agents.md`
and follow its rules ([L-8](#l-8--guardrails)). The learn job is the
reviewer-side sibling of RP's *agent-context tuner* (2.2): the tuner asks
"what do authors keep getting wrong?" and edits `AGENTS.md`; the learn job
asks "what does the reviewer keep getting wrong or missing?" and edits
`REVIEW.md`. Both read the same harvested outcomes, so the tuner can be
built on the harvest job's data rather than collecting its own.

## L-2 — Signals

All read from GitHub by the harvest job and joined to findings by the hidden
marker's fingerprint. In keeping with [P-1](README.md#principles) the
primary signal needs no model.

| Signal | How detected | Outcome |
|---|---|---|
| **Reply prefix** `[wrong]`, `[intentional]`, `[not-worth-it]` (RP templates §5) | Text match on thread replies | That category. The one-line reason is kept |
| **Resolved by a code change** | The bot's own "Verified fixed" reply and resolve; or a thread a person resolved after the flagged lines changed | `fixed` |
| **Suggestion committed** | GitHub suggestion applied | `fixed` |
| **Resolved, no prefix, no change** | Thread resolved, lines untouched, no prefix | `unlabelled` — kept as such, with the reply text. Not guessed by a model; the share of unlabelled outcomes is itself reported as a data-quality gap (RP M3) |
| 👍 / 👎 reaction | Reactions API | Secondary; recorded, not required |
| **Missed issue** | A human review comment that led to a code change where the bot had no finding | Recall signal |
| **Escaped bug** | A later PR whose description says `Follow-up to: #N` (RP M2) | Recall signal, and an eval case ([E-2](05-evaluation.md#e-2--corpus)) |
| **Teaching comment** | A maintainer comment tagged `rule:` (RP §5.5) | Direct candidate for a `REVIEW.md` line |

The four outcome categories — `fixed`, `wrong`, `intentional`,
`not-worth-it` — are RP Loop A's, unchanged. High `wrong` or `not-worth-it`
share means noise.

Each harvested item becomes an **outcome** record:
`{fingerprint, runId, outcome, actor role, reason?, at}`.

As built (R-3 step 1, `src/core/outcomes.ts`): one record per *published*
finding, stored per PR and rewritten while the PR changes. `outcome` is
absent while the thread is open. Besides the fields above it keeps the
thread root's comment ID, tag, category, anchor, `ruleRefs`,
`mechanizable`, the thread's resolved and outdated state, 👍/👎 counts on
the root, which signal decided, and whether the actor is the PR's author.
Actor roles are `maintainer` (author association OWNER, MEMBER or
COLLABORATOR), `contributor` and `bot`; logins are not stored
([O-4](10-metrics.md#o-4--what-these-numbers-are-not)). The latest explicit
signal (a person's prefix reply, the bot's "Verified fixed") wins; without
one, a resolved thread whose lines changed (GitHub `isOutdated`, which also
covers a committed suggestion) is `fixed`, and any other resolved thread is
`unlabelled`. GitHub does not timestamp a resolution, so `at` is then the
thread's last comment. A marker counts only on a Bot-authored root that a
stored run record lists among its published comments (H-50, H-77).

## L-3 — Where a lesson lands

Cheapest effective place first; this is RP §5.3's order.

| Level | Form | Effect on a review |
|---|---|---|
| 0 Observation | Outcome records in the store | none |
| 1 Lint rule | Change to the repository's linter configuration | CI catches it; reviewer never sees it |
| 2 CI check | Script or program in the repository's check command and CI | Same |
| 3 `REVIEW.md` line | "Focus on", "Don't flag", a clarification, or a skip path | Read by the reviewer on every run |
| 4 `AGENTS.md` line | Convention or verify step (the tuner's territory) | Prevents the mistake at authoring time |
| 5 Shared guideline | Proposal to the source-of-truth repository when the same lesson appears in two or more repositories | Vendored to every repo by the sync tool |

Notes:

- `REVIEW.md` is owner-written and must stay short. The learn job proposes
  **edits** — including deletions and merges — not only additions.
  Provenance (which PRs and findings motivated the change) goes in the pull
  request description, not in the file.
- Vendored shared files are never edited in place (RP D8). For level 5 the
  learn job opens an issue or PR against the source-of-truth repository, or
  proposes a repo-specific exception line in that repo's `REVIEW.md`.
- As built (R-9 steps 5 and 6): the learn report lists *shared lessons*,
  the same kind of comment at the threshold in two or more repositories
  (Q-70), and names the organization's rules repository's `org/REVIEW.md`
  as where they land ([R-9](07-roadmap.md#r-9--central-rules)). A learn
  proposal can target a file of the rules repository and become a PR there.
- A mechanical rule that cannot yet be a check may sit in `REVIEW.md`
  marked *(CI)* / temporary, as the pilot file already does. The learn job
  tracks these and proposes the check.

## L-4 — Proposing `REVIEW.md` changes

Steps 1–3 are deterministic and always run. Their result — the clusters,
with links, outcomes and reply reasons — is written to the job's report
issue and exported as data. That alone is useful: an owner, or a person
working with a strong model in an interactive session, can take a cluster
from the report and write the `REVIEW.md` change themselves.

Steps 4–7 need a model (the optional `learner` role). A deployment that
does not configure one stops after step 3.

1. **Select** outcomes since the last run.
2. **Cluster** findings that are "the same kind of comment": group by
   category, cited `REVIEW.md` heading (`ruleRefs`), location pattern and
   outcome. With a `learner` role configured, it may merge or split groups
   by reading them.
3. **Threshold.** A cluster counts only when it spans **at least 3 PRs**
   (the same bar as RP's tuner). One loud reply is not a pattern.
4. **Map cluster to action:**

   | Cluster | Proposed action |
   |---|---|
   | Repeatedly `wrong` for the same pattern | Clarification or "Don't flag" line with the reason taken from the replies |
   | Repeatedly `intentional` | "Don't flag" line naming the intentional pattern and why |
   | Repeatedly `not-worth-it` | Demote to Nit, or "Don't flag" |
   | Repeated missed issues / escaped bugs | "Focus on" line, phrased as the question a reviewer should ask |
   | Human left the same comment twice | Move it into `REVIEW.md` (RP §5.3) |
   | Mostly `fixed` and mechanizable | Go to [L-5](#l-5--promotion-to-a-deterministic-check) instead |

5. **Draft** the edit, scoped as narrowly as the evidence allows.
6. **Validate by replay** ([E-4](05-evaluation.md#e-4--replay-harness)):
   re-run the source PRs with the edited `REVIEW.md`. A "Don't flag" line
   must remove the unwanted findings and must not remove any finding whose
   outcome was `fixed`. A "Focus on" line must produce the missed finding on
   the source PRs. These are mechanical comparisons by fingerprint and
   location. The eval-set replay report is attached as well, for the PR's
   reviewer to judge under
   [E-5](05-evaluation.md#e-5--acceptance-procedure).
7. **Open a PR** with the edit, the evidence ("seen in #12, #15 and #19"),
   and the replay report. Code owners of `REVIEW.md` approve.

As built (R-5 step 1, `src/core/learn.ts`, `review-bot learn report`):
steps 1–3 from the store's outcome and metrics records alone, as JSON
(`kind: "learn"`) and inert Markdown, the same store giving the same bytes.
*Select*: outcomes decided at or after `--since` (default: all), and the
missed issues of PRs that ended from then on; open threads and open PRs are
left out. *Cluster*: same outcome, category, first cited rule (`ruleRefs[0]`,
normalized as a heading) and location pattern, the path's first directory
and kind of file (`pkg/**/*.go`, `pkg/**/*_test.go`); missed issues by
pattern alone ([Q-45](07-roadmap.md#open)). *Threshold*: 3 PRs of findings
that count: a reply only when a maintainer wrote it, a `fixed` whoever
decided it, every missed issue ([Q-46](07-roadmap.md#open)). Each cluster
carries step 4's action as a suggestion; a `fixed` cluster that is mostly
mechanizable in a group (same category, rule and pattern) that is mostly
`fixed` is flagged as an L-5 check candidate. A cluster's id is a hash of
its key, so the same cluster has the same id in every run.

As built (R-5 step 4, `src/learn/draft.ts`, `review-bot learn draft`):
steps 4–5 for each cluster at the threshold whose action is a `REVIEW.md`
line (not check candidates, which are R-6). One `learner` step per
cluster, with the system prompt `pi-review/prompts/learn-proposal.md`, no
read or query tools and an empty read root; the cluster (replies as JSON)
and the default branch's `REVIEW.md` are in its prompt, fenced as data. It
calls `submit_proposal` with one list item to add, replace or delete, or
`none`. Code applies the edit (`src/core/learn-proposal.ts`); one that
does not apply goes back to the model as the tool's error. The new text is
one line of at most 300 characters, with no heading, fence, HTML comment,
control, bidi or zero-width character. The proposal (`drafted`,
`declined` or `refused`) is stored as
`learn/proposals/<cluster id>.json` with the evidence, the `REVIEW.md`
SHA-256 it was drafted against and the step's usage. A cluster with a
stored proposal is not drafted again, unless it was refused
([Q-51](07-roadmap.md#open), [Q-52](07-roadmap.md#open)).

As built (R-5 step 5, `src/core/learn-validate.ts`, `src/learn/validate.ts`,
`review-bot learn validate`): step 6 as an eval. Each source PR is a case
at the head of the run that published the cluster's findings there (for
missed issues, the PR's newest run with a review), its base the merge base
of that run's base and head. The cluster's findings are the *unwanted*
ones (labelled `wrong` in the corpus), the same run's `fixed` findings are
expected issues to *keep*, and missed issues with lines are expected
issues to *find*. Variant `baseline` has the current `AGENTS.md`,
`REVIEW.md` and `.review/` files, `candidate` the same with the edit; the
models come from a variants file. Verdict over the reviewed runs: `fail`
when the candidate still produces an unwanted finding in any run (for a
demotion, as more than a Nit), loses a kept finding the baseline
produced, or finds a missed issue in no more than half its runs;
`inconclusive` when there is nothing to compare; else `pass`
([Q-53](07-roadmap.md#open)). The verdict is stored in the proposal; the
corpus, the eval report (E-5) and the verdict are written as files.
Validation runs where `eval` runs, not in the learn workflow
([Q-54](07-roadmap.md#open)).

As built (R-5 step 6, `src/learn/propose.ts`, `review-bot learn propose`,
the learn workflow's `propose` job): step 7. A proposal whose replay
passed with a real model (a scripted replay is no evidence, E-4) becomes a
PR from `agent/review-learn/<id>` to the default branch, labelled
`agent/review-learn`. The branch is made at the default branch's head and
gets one commit that changes `REVIEW.md` from the blob that was read; the
PR body has the edit, the learner's rationale, the evidence with links to
the threads, and the replay's verdict per source PR, all model and reply
text inert. No PR when `REVIEW.md` changed since drafting, when a
labelled PR or issue already carries the proposal's marker (open, merged
or closed), or over the review budget ([Q-55](07-roadmap.md#open),
[Q-56](07-roadmap.md#open)).

As built (R-9 step 6): a proposal may carry a `target` in the
organization's rules repository, `org/REVIEW.md` or
`repos/<name>/REVIEW.md` ([R-9](07-roadmap.md#r-9--central-rules)).
Drafting reads that file (`learn draft --rules-repo --target`, or a
repository's central file when it has no `REVIEW.md` of its own),
validation replays the source PRs with the rules repository's files on
both sides and the target edited in the candidate (`learn validate
--rules-dir`), and `learn propose --rules-repo` opens the PR on the rules
repository, editing only the target, under the same marker and blob
checks and that repository's own budget ([Q-71](07-roadmap.md#open)).

## L-5 — Promotion to a deterministic check

Inputs: the `mechanizable` field every reviewer fills in
([A-3](02-architecture.md#a-3--finding)), plus outcomes.

Codemode scripts saved with run records
([A-6](02-architecture.md#a-6--run-record)) are a possible further input.
Whether any are usable as detectors is evaluated in
[R-6](07-roadmap.md#r-6--promotion-to-checks) before anything depends on it.

A cluster is a **check candidate** when its findings are mostly marked
mechanizable, it spans at least 3 PRs, and its outcomes are mostly `fixed`.

As built (R-6 step 1, `src/core/script-census.ts`, `review-bot learn
checks`): the saved scripts are read back from the store with their run
records and classed by rules on their source and nested calls, never by
running them: a *detector* calls only `grep`, `find` and `ls`, with
literal arguments, and greps at least one directory (or the whole tree)
for a literal pattern; a *one-off* reads or greps named files or builds
its arguments at run time; *other* calls no tool; a script whose source
was cut or redacted, or that did not end `ok`, is *not replayable*
([Q-58](07-roadmap.md#open)). Each check candidate of the learn report
lists the scripts whose published findings (by `scriptId`) are in it.

As built (R-6 step 2, `src/core/check-fixtures.ts`, `learn checks
--repo-dir`): a must-flag case is a counted finding's anchor at the head
its run reviewed; its must-not-flag case is the same file at the PR's
newest later reviewed head (the store keeps no merge commit, so a fix
after the bot's last review has none). The trees come from a local clone
through `git archive`, each commit extracted once and read as data. A
check holds on a must-flag case when it reports a line in the anchor's
range, and on a must-not-flag case when it reports no line whose text is
one of the flagged lines ([Q-59](07-roadmap.md#open)).

As built (R-6 step 3, `src/learn/hold.ts`, `learn checks --replay`): each
distinct detector source behind a candidate is replayed with pi's replay
(no model; `codemode` with only `grep`, `find` and `ls` over the tree,
read-only) on the tree of every must-flag case and its must-not-flag case.
Its hits are pi's `path:line: text` lines. It *holds* when it reports every
flagged line, there is at least one must-not-flag case, and it reports none
of the flagged lines there ([Q-60](07-roadmap.md#open)). The replay runs
model-written code that read PR content, so it runs only in `learn checks`,
in a process with no token and no model key, never in the learn workflow.

As built (R-6 step 4, `src/core/check-gen.ts`, `src/learn/check-build.ts`,
`learn checks --build`): steps 1, 3 and 4 for a detector that held and
makes one search. The mechanism is the cheapest one the bot can build
without a model: a POSIX shell script (`find` and `grep -E`) under
`.review/checks/<id>/`, with `must-flag/` and `must-not-flag/` fixtures and
a `test.sh` that makes it fail on purpose; the script prints how many
files it checked and never scans `.review/` or a `.git` directory
(binary files are counted, never a hit). Only a pattern in the subset
where ripgrep, `grep -E` and JavaScript agree is accepted
([Q-61](07-roadmap.md#open)). The check is run in-process on the fixtures
(a flagged file it misses refuses the proposal; a fixed file it still
flags is left out of `must-not-flag/`) and over the default branch of the
clone, whose hits are listed as probable false positives. The line it
replaces is the cited `REVIEW.md` item ([Q-62](07-roadmap.md#open)).
Linter configuration and AST rules are not built.

As built (R-6 step 5, `learn propose`): step 5. A ready check proposal
becomes one PR from `agent/review-learn/<id>` adding the check, its test
and fixtures and removing the cited line, under L-8's budget (shared with
`REVIEW.md` proposals, which go first) and its marker rule. The PR does
not change CI: an App that may edit workflows is a larger privilege than
the learn job has, so the PR says which command to add, and a code owner
wires it in before merging ([Q-63](07-roadmap.md#open)). No PR when
`REVIEW.md` changed since the check was built (if it deletes a line) or
the check's files already exist.

The learn job then:

1. **Chooses the cheapest adequate mechanism**: enable or configure an
   existing linter rule → AST pattern rule → small script or Go program in
   the repository's check command. Prefer configuration over new code.
2. **Builds fixtures from history.** The flagged snippets are must-flag
   cases; the fixed versions from the same PRs are must-not-flag cases.
3. **Meets RP §3.1's "evidence must be able to fail".** The check ships
   with a test that makes it fail on purpose, and every run prints how much
   it looked at ("checked 14 files") so that a check silently checking
   nothing is visible.
4. **Runs it over the default branch and the eval corpus** and lists the
   hits. Hits on code that was never flagged, or was accepted by reviewers,
   are probable false positives.
5. **Opens a PR against the repository** adding the check to CI and to the
   local check command, **and deleting the corresponding `REVIEW.md` line**
   in the same PR (RP §3.1: when the check exists, the line goes).

After merge the reviewer no longer reports that class, because `REVIEW.md`'s
"Don't flag: anything a CI check enforces" covers it. That is how model
spend on a class of issue goes to zero.

The bot does not host or run these checks. Where a lint change needs the
codebase fixed first, the PR says so and it becomes readiness work, not an
automatic change.

## L-6 — Pruning

Knowledge that only grows becomes noise, and RP §5.3 schedules a quarterly
prune by owners. The learn job supplies the data for it in its report: per
`REVIEW.md` line, how often it was cited by a finding (`ruleRefs`) and the
outcome mix of those findings. It proposes removing lines that have not
been cited in a long window. Owners decide.

It also supplies RP D5's spot-check ("does the reviewer follow
`REVIEW.md`?") with a sample of reviews and the lines they applied.

As built (R-5 step 2, `src/core/learn-rules.ts`, `learn report
--review-md`): the lines are `REVIEW.md`'s headings and the top-level list
items under each, numbered per heading (`Focus on 1`), as the method skill
cites them. A citation is a published finding's `ruleRefs` entry, matched
to a heading, a heading and item number, or the start of an item's text;
citations of other files are counted per file, and citations that match no
line are listed ([Q-49](07-roadmap.md#open)). Per line: citations, those in
the window, PRs, the outcome mix and the last citation, timed by the run
that published the finding. Prune candidates are items not cited in the
window (90 days to the newest data), outside the sections that prevent or
frame findings ("Don't flag", "Skip these paths", "Limits", "Needs a
human", "What failure looks like here"), and only once the store's runs
reach back to the window's start ([Q-48](07-roadmap.md#open-questions)). Items marked
`(CI)` are listed (L-3). The spot-check is the newest five runs in the
window that published, with the lines their findings cited. Only the root
`REVIEW.md`; per-area files (A-5) are not covered yet.

## L-7 — Teaching and interviewing, outside the bot

A separate activity from the bot, and deliberately so. The expected setup
is that the bot reviews with an inexpensive model, while a stronger model
is used by people interactively (for example in Claude Code) and is not
wired into CI at all. That stronger session can:

- **interview a review** — read a run record and the PR, and question what
  the reviewer traced, assumed, missed or got wrong;
- **re-review** a PR independently and compare;
- **judge** replay results for an acceptance decision
  ([E-0](05-evaluation.md#e-0--what-is-in-the-bot-and-what-is-not));
- **write the lesson** as a change to `REVIEW.md`, the shared guidelines,
  or the bot's method skill.

What the bot owes this activity:

- **Run records worth interviewing**: every finding including dropped ones
  with reasons, what was traced versus assumed, which knowledge was loaded,
  and per-step usage ([A-6](02-architecture.md#a-6--run-record)).
- **A replay command** that re-runs any past PR with a given configuration
  and writes the result as files
  ([E-4](05-evaluation.md#e-4--replay-harness)).
- **An import path for independent reviews**: a review produced elsewhere,
  in the same payload shape, can be dropped next to a replay and diffed
  mechanically against it.
  As built (R-7 step 5, `src/core/review-diff.ts`, `review-bot compare
  <imported.json> <bot.json | case dir>`): the imported review is GitHub's
  review payload, bare or as the bot's dry-run output; the other side is a
  dry run's or live run's output, or an eval case directory, whose
  `run-<n>.review.json` files are compared one by one. Inline comments are
  matched by file and overlapping lines (`--tolerance` lines apart,
  default 0), one to one, the same tag first. The diff lists the imported
  comments the bot did not make, those it also made with "k of N runs"
  and how often with the same tag, and the bot's comments the imported
  review did not make. Summaries, replies and summary-only Pre-existing
  items are not compared ([Q-98](07-roadmap.md#open)). JSON (`kind:
  "review-diff"`) or inert Markdown.
- **One way in for lessons**: they arrive as ordinary pull requests to the
  repository's files or to the method skill, and are checked by replay like
  any other change. A lesson only the cheaper model needs belongs in the
  method skill, not in a repository's `REVIEW.md`.

## L-8 — Guardrails

From RP `04-maintenance-agents.md` §1, applied to harvest and learn:

As built (R-5 steps 3 and 6): *report-only start*: learn PRs need
`REVIEW_BOT_LEARN_PRS=on`; *review budget*: `--max-open` (default 2) of the
bot's open learn PRs per repository, the rest waiting; *no duplicates*: a
hidden marker per proposal on its PR, checked against every labelled PR
and issue; *kill switch*: `REVIEW_BOT_LEARN=off` stops every job;
*measured*: merged against closed unmerged in the report, flagged below
50 %; *least privilege*: the code writes only `agent/review-learn/<id>`
branches, which the App token itself cannot enforce ([Q-57](07-roadmap.md#open)).

- **Report-only start.** The learn job first runs for a few cycles writing
  only its report issue. It opens PRs once its owner trusts the proposals.
- **Review budget.** At most 1–2 open learn PRs per repository. Further
  proposals wait in the report.
- **No duplicates.** Output is labelled `agent/review-learn`. Before
  proposing, check open PRs and issues, and ones closed as won't-fix; a
  rejected proposal does not come back.
- **Kill switch.** A repository variable disables each job without a PR.
- **Named owner** for the job; **measured** by proposals merged vs closed
  unmerged — retune or switch off below roughly 50 % acceptance.
- **Least privilege.** Pushes only to `agent/*` branches.
- **Same report envelope** as the other tools (RP `04-maintenance-agents.md`
  §6), `tool: "review-bot"`.

Specific to learning:

- Reply and comment text is untrusted input to the `learner` role. It has
  no tools beyond reading the store and writing a proposal.
- Only maintainers' outcomes count towards thresholds. Outside
  contributors' replies and reactions are recorded but not counted.
- Nothing learned takes effect until merged to the default branch
  ([D-7](README.md#key-decisions)).
