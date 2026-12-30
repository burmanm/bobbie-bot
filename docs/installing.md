# Installing review-bot in a repository

This page is for maintainers of a repository that adopts the automated
review (R-2). It covers the workflow file, the secrets and variables it
reads, the two identities it can post as, who gets reviewed automatically,
and what each job can and cannot do.

Design references: [C-2 to C-5](plan/06-ci-and-security.md),
[S-8, S-9](plan/03-review-pipeline.md), [A-5, A-7](plan/02-architecture.md).

## What runs

One workflow, `review-bot`, triggered by `pull_request_target` (opened,
reopened, ready for review, synchronize, labeled) and by manual dispatch with
a PR number. It has five jobs:

| Job | Runs when | Does |
|---|---|---|
| `gate` | every trigger (except label events for other labels) | Decides whether this PR is reviewed now. If not, completes the `ai-review/<name>` check as *skipped* with the reason |
| `remove-label` | the gate says the authorization label is stale | Removes it |
| `prepare` | the gate authorized a review | Downloads the base and head trees, runs `go mod download` for the head's `go.mod`, uploads both trees and the module cache as an artifact |
| `setup` | the gate authorized a review and `REVIEW_BOT_AGENT_DIR` is set | Installs the packages the [agent directory](#the-agent-directory) lists, with lifecycle scripts off, in a job with no secret and no token permissions; hands the result to `review` as an artifact |
| `review` | after `prepare` and `setup`, also when either failed | Reviews the prepared snapshot as the pi command `/review-bot`, posts one review and the check, uploads the run record. A final always-run step completes the check if the review did not |

A newer push cancels the run in flight for the same PR.

## Before you start

- The repository has a `REVIEW.md` on its default branch. Without one the
  review completes as *skipped* ("not onboarded", A-5).
- You have a model provider key (OpenRouter today, C-6) and have chosen the
  models for the `reviewer` and `verifier` roles. There is no default model.
- You have decided which identity the bot posts as (next section).

## Install the workflow

The review-process sync tool vendors `workflows/review-bot.yml` from this
repository as `.github/workflows/review-bot.yml` and sets the action
reference to a reviewed commit of this repository. By hand:

1. Copy `workflows/review-bot.yml` to `.github/workflows/review-bot.yml` on
   the default branch.
2. Replace every `REVIEW_BOT_OWNER/review-bot/action@0000000000000000000000000000000000000000`
   with `<owner>/review-bot/action@<full commit SHA>`. Always a full SHA,
   never a branch or tag.
3. Add the secrets and variables below.

`pull_request_target` always runs the workflow file from the base branch, so
a PR cannot change the workflow that reviews it.

## Secrets and variables

Secrets (repository or organization):

| Secret | Required | Used by |
|---|---|---|
| `OPENROUTER_API_KEY` | yes | the review step only |
| `REVIEW_BOT_APP_PRIVATE_KEY` | with the GitHub App identity | gate, remove-label, review (to mint a short-lived installation token); the gate also mints one for a private [rules repository](#central-rules) |

Variables (repository or organization; all optional except the models). An
unset variable leaves the agent directory's `settings.json` in effect (F-7):

| Variable | Default | Meaning |
|---|---|---|
| `REVIEW_BOT_AGENT_DIR` | — | The operator's pi agent directory, a path in this repository (`settings.json` with `reviewBot` and `enabledModels`, `models.json`). Read from the **default branch's** head, never from a PR |
| `REVIEW_BOT_AGENT_DIR_REPO` | — | Take `REVIEW_BOT_AGENT_DIR` from an organization configuration repository instead: `owner/name@<40-hex commit SHA>`. The gate's token must be able to read it |
| `REVIEW_BOT_MODELS` | — | Role→model map, one per line: `reviewer=openrouter/<vendor>/<model>` and `verifier=openrouter/<vendor>/<model>`. Without a verifier, Important findings are posted as unverified |
| `REVIEW_BOT_THINKING` | — | One per line, `<role>=off\|minimal\|low\|medium\|high\|xhigh\|max` |
| `REVIEW_BOT_PROVIDERS` | — | OpenRouter only, one per line, `<role>=<provider>,<provider>`: the upstream providers allowed to serve the model |
| `REVIEW_BOT_MAX_COST_USD` | 5 (pipeline default) | Spend cap for one run |
| `REVIEW_BOT_NAME` | `main` | Reviewer name; the check is `ai-review/<name>` |
| `REVIEW_BOT_AUTH_LABEL` | `ai-review/approved` | Authorization label (C-4) |
| `REVIEW_BOT_AUTH_LABEL_LIFETIME` | `per-push` | `per-push` or `per-pr` (Q-10) |
| `REVIEW_BOT_TIMEOUT_MINUTES` | 40 | Time limit of the review step. The run deadline is capped three minutes inside it; a lower `runTimeoutSeconds` in settings or the YAML applies |
| `REVIEW_BOT_JOB_TIMEOUT_MINUTES` | 50 | Time limit of the review job; keep it a few minutes above the step's so the always-run steps get to run |
| `REVIEW_BOT_PREPARE_TIMEOUT_MINUTES` | 20 | Time limit of the prepare job |
| `REVIEW_BOT_AGENT_DIR` | — | The [agent directory](#the-agent-directory): a directory in this repository, read from the default branch's head |
| `REVIEW_BOT_AGENT_DIR_REPO` | — | Take `REVIEW_BOT_AGENT_DIR` from another repository at a pinned commit instead: `owner/name@<40-hex SHA>` |
| `REVIEW_BOT_SETUP_TIMEOUT_MINUTES` | 15 | Time limit of the setup job |
| `REVIEW_BOT_GO_VERSION` | `go.mod` | Go used by `go mod download`. `go.mod`: the `toolchain` line, else the `go` line, of the head commit's `go.mod` in the first `REVIEW_BOT_GO_MODULES` directory (`stable` if it has neither). Or a version such as `1.26.x`. With `GOTOOLCHAIN=local` an older Go than `go.mod` asks for fails, and the review then runs without a module cache |
| `REVIEW_BOT_GO_MODULES` | `.` | Directories with a `go.mod`, space-separated |
| `REVIEW_BOT_APP_ID` | — | Set it to use the GitHub App identity |
| `REVIEW_BOT_RECORD_RETENTION_DAYS` | 90 | Retention of the run-record artifact |
| `REVIEW_BOT_CI_REQUIRE` | `off` | Wait for CI before reviewing ([below](#waiting-for-ci)): `off`, `all`, `required`, or names, comma-separated |
| `REVIEW_BOT_CI_ON_FAILURE` | `skip` | `skip` or `review` when required CI failed |
| `REVIEW_BOT_CI_TIMEOUT` | `6h` | How long a PR waits for CI |
| `REVIEW_BOT_IMAGE` | the digest in `action/image.lock` | The action image ([below](#the-action-image)): `build`, or `<registry>/<name>@sha256:<digest>` |
| `REVIEW_BOT_NO_HISTORY` | — | `true`: no history or issue tools ([private repositories](#private-repositories)) |
| `REVIEW_BOT_HISTORY_READ` | — | `true`: the App token of the review job also requests `contents: read` and `issues: read` ([private repositories](#private-repositories)) |
| `REVIEW_BOT_RULES_REPO` | — | The organization's [rules repository](#central-rules), a repository name in this repository's owner. Read at its default branch's head |
| `REVIEW_BOT_RULES_REF` | — | Read the rules repository at this commit (40-hex SHA) instead |
| `REVIEW_BOT_STATE` | — | `true` turns on [the PR state workflow](#the-pr-state-workflow) |
| `REVIEW_BOT_STATE_REQUIRE` | `REVIEW_BOT_CI_REQUIRE`, else `all` | The checks that must have passed before that workflow labels or merges a PR: `all`, `required`, or names |

Per-step limits, roles, tools and skip rules are set in the agent
directory's `settings.json` under `reviewBot`; the base branch's
`.review/review-bot.yaml` can narrow them (format in
[running-dry-run.md](running-dry-run.md#configuration)).

**`.review/review-bot.yaml` on the base branch can only lower limits**
(F-7): a higher one, for example `runCostUsd` above
`REVIEW_BOT_MAX_COST_USD` or `runTimeoutSeconds` above the review step's
deadline (2220 by default), completes the check *neutral* without a review.
It can pick a model only from `enabledModels` in `settings.json`. It does
replace the variables (C-2, A-5) for skip rules, `authorization.label` /
`authorization.lifetime`, and `ci.require` / `ci.onFailure` / `ci.timeout`. The reviewer name is never read from it. Two
caveats about the label:

- If the YAML or `settings.json` sets `authorization.label`, set
  `REVIEW_BOT_AUTH_LABEL` to the same name. The workflow drops label events for other labels before any job
  starts, using the variable.
- A YAML file that does not parse is reported by the review as a
  configuration error; the gate keeps the variable's label and uses
  `per-push`, the stricter lifetime.

## The agent directory

The bot is configured as any pi module is (F-7): a pi agent directory, the
same one you can point `pi` at locally. Put it in a directory on the
default branch (for example `.github/review-bot/`) and set
`REVIEW_BOT_AGENT_DIR` to that path, or keep it in an organization
configuration repository and also set `REVIEW_BOT_AGENT_DIR_REPO` to
`owner/name@<commit SHA>`. It is never read from the PR, neither its head
nor its base (D-19): packages run code and `models.json` can run a command.
The gate fetches it through the API; a change takes effect when it is
merged.

`settings.json`:

```json
{
  "packages": [
    "npm:@org/pi-provider-x@1.2.3",
    "git:github.com/org/pi-tool@<40-hex commit>"
  ],
  "enabledModels": ["openrouter/vendor/*"],
  "codemode": { "mode": "on" },
  "reviewBot": {
    "roles": {
      "reviewer": { "model": "openrouter/vendor/model:high", "tools": ["+codemode"] },
      "verifier": { "model": "openrouter/vendor/other" }
    },
    "limits": { "runCostUsd": 5 }
  }
}
```

| Key | Meaning |
|---|---|
| `packages` | pi packages loaded into the model steps, pinned: `npm:<name>@<exact version>`, `git:<host>/<path>@<commit SHA>` (https only), or `./node_modules/<name>` from a `package.json` and lockfile next to `settings.json`. Ranges, branches and paths outside the directory are refused |
| `enabledModels` | Models `.review/review-bot.yaml` may pick for a role. Without it the YAML cannot change a model |
| `codemode` | pi's own settings for its built-in `codemode` tool (`mode`: `on` or `only`; `inlineBudget`) |
| `reviewBot.roles.<role>.model` | `provider/id[:thinking]`, as pi's `--model` takes it. The `REVIEW_BOT_MODELS` variable replaces it |
| `reviewBot.roles.<role>.tools` | Changes to the role's read-only default, in pi's `defaultTools` syntax: `"+codemode"` enables codemode for that role, `"+<tool>"` a tool from a listed package, `"-<tool>"` removes one |
| `reviewBot.codemode.models` | `true` lets codemode scripts call `models.*` (default `false`) |
| `reviewBot.limits`, `skip`, `ci`, `authorization` | As in `.review/review-bot.yaml`, which can only narrow them |
| `reviewBot.acpAgents` | ACP agents a role's `acp/<name>` model can name, as `--acp-config`'s `agents`: `command`, `args`, `env`, `model`, `usage`. `env` values must be `$NAME` references to the review step's environment (pass them with `provider-env`), so no key is written here; a `command` path without a leading `/` is relative to the agent directory. The action's `acp-config` replaces an agent of the same name |
| `reviewBot.unverified` | `post` (default): an Important finding the verifier could neither confirm nor refute is a thread labelled unverified. `summary`: it is listed in the summary only and opens no thread (Q-8). Not settable in the YAML |

`models.json` (optional) holds custom providers and endpoints, extra model
ids and `modelOverrides` (prices, context), in pi's format. Keys come from
environment variables, `"apiKey": "$NAME"`; add the variable's name to the
action's `provider-env` and the secret to the review step's `env`.

An `AGENTS.md`, `SYSTEM.md` or `APPEND_SYSTEM.md` in the directory is
refused. The workflow variables override `settings.json`, and the base
branch's `.review/review-bot.yaml` can only narrow both.

Check it locally: `PI_CODING_AGENT_DIR=<dir> pi --list-models` shows what
the bot can use, and `/review-bot --dry-run --pr <owner/repo#N>` in that pi
runs the same review, posting nothing.

**Packages are installed before any secret is present.** The `setup` job
downloads the gate's copy of the directory, runs `review-bot setup` in the
action image with network but no GitHub token, no provider key and no token
permissions, with lifecycle scripts off (npm and git configuration that
names programs is pinned too), and uploads the installed directory as an
archive. The review job unpacks it with the snapshot's validating extractor
in a container without network, mounts it read-only and checks every listed
package before anything loads; a missing one is a configuration error. The
review job downloads nothing. Only listed packages load; a dependency that
happens to be a pi package does not.

**A module is code with the model key and the GitHub token.** It runs in
the review job and can do anything pi allows: add tools, replace the bot's
tools, change prompts and responses through hooks (F-7). A module that gives
the model a shell, network access or an unconfined file reader also gives it
to whoever writes the PR, through prompt injection. The defaults have none.
Review a package's source as you would any dependency, pin it, and treat
adding or upgrading one as a change to replay (E-5). The run record lists
every loaded package and version, and the review summary lists the extra
tools that were active.

**Codemode.** With `"+codemode"` in a role's `tools`, the model can write a
script that calls that role's other tools in pi's sandbox (no file system,
network or process access); path checks apply to calls from scripts too,
and their usage counts toward the spend cap. `codemode: false` in
`.review/review-bot.yaml` turns it off for the repository. Every script a
run executes is saved, secrets scrubbed, as `scripts.json` next to the run
record (below).

## Identity: `GITHUB_TOKEN` or a GitHub App

Both are supported (C-5). A personal access token is not: its comments are
not Bot-authored and it cannot create check runs.

| | `GITHUB_TOKEN` (default) | GitHub App |
|---|---|---|
| Setup | none | an App per organization, installed on the repository |
| Posts as | `github-actions[bot]` | the App's own name |
| Recognises its own comments | by hidden marker and the review ID on its check run | by hidden marker and the review ID on its check run |
| Check run owner | the Actions app | the App |

To use an App:

1. Create a GitHub App with repository permissions **Checks: read and
   write**, **Pull requests: read and write**, **Contents: read**,
   **Commit statuses: read**, **Actions: read** and **Metadata: read**. No
   webhook, no other permission. (The gate requests the two CI reads on
   every run, for [waiting for CI](#waiting-for-ci); a token request for a
   permission the App lacks fails.) On a private repository that wants the
   history tools, also **Issues: read**.
2. Install it on the repository.
3. Set the variable `REVIEW_BOT_APP_ID` and the secret
   `REVIEW_BOT_APP_PRIVATE_KEY`.

The workflow then mints a token per job with
[`actions/create-github-app-token`](https://github.com/actions/create-github-app-token)
(pinned by commit SHA), scoped down to that job's permissions. Without the
variable every job uses its own `GITHUB_TOKEN`.

The gate, the review and the always-run step all use the same identity,
because a check run can only be completed by the identity that created it.
If you make `ai-review/<name>` a required check, select the matching app as
its source in branch protection. The check reports whether the review *ran*
(`success`, `skipped`, `neutral`), never whether findings exist; Important
findings block merging through conversation resolution (S-7).

## Who gets an automatic review

Rules (C-4, Q-10):

- **Author with write access or above** (admin, maintain, write, checked
  through the permissions API): reviewed when the PR opens and on every push.
- **Anyone else**: the check completes as *skipped* with "a maintainer
  reviews the changes and applies the label". When someone with write access
  applies the authorization label, the PR is reviewed at the head the
  maintainer saw.
  - `per-push` (default): the next push, or reopening the PR, removes the
    label and skips; the maintainer applies it again after looking at the new
    commits.
  - `per-pr`: the label stays and every later push is reviewed.
- A label applied by someone without write access (for example the triage
  role) does not count and is removed.
- **Manual dispatch** (Actions → review-bot → Run workflow, with the PR
  number) reviews the PR's current head regardless of author; dispatching
  needs write access, and the gate checks it again.
- Bots such as Dependabot are not collaborators, so their PRs need the label.

The repository setting "Require approval for first-time contributors" does
not apply to `pull_request_target`; keep it on for your other workflows. For
this workflow the gate is the control.

## Waiting for CI

Optional, per repository (C-9): the bot does not review a head commit until
the repository's own CI has passed on it. Set it in
`.review/review-bot.yaml` on the base branch (or with `reviewBot.ci` in
`settings.json` or the `REVIEW_BOT_CI_*` variables, which the YAML
replaces):

```yaml
ci:
  require: all             # off | all | required | [build, "ci/jenkins", Tests]
  onFailure: skip          # skip | review
  timeout: 6h
```

- `all` means everything that reports on the head commit (Q-104): every check
  run, commit status and workflow run, but not `ai-review/*` or review-bot's
  own workflows. There is no list to maintain. A check that is skipped
  passes; one that is still running, or that the branch requires and has not
  reported, is waited for. A re-run replaces the run before it. A PR no CI
  runs for waits until the timeout.
- `required` means the base branch's required status checks (branch
  protection and rulesets) minus every `ai-review/*` check. A list may name
  check runs (job names), commit-status contexts or workflow names.
- After authorization the gate looks at those checks on the head commit:
  all passed (`success`, `skipped`, `neutral`) → review; one failed →
  `skip` completes `ai-review/<name>` as *skipped*, "CI failed: <names>",
  and `review` reviews anyway and says so in the summary; any pending or not
  yet reported → `ai-review/<name>` is created **queued**, "Waiting for CI:
  <names>", and nothing else runs (no prepare, no model).
- A waiting PR is resumed by `workflow_run` (any workflow but this one
  completing for a PR head), `status` (CI reporting commit statuses from
  outside Actions) and a sweep every 30 minutes. They run from the default
  branch, find the PR by listing open PRs whose head is the commit (fork PRs
  are not named in these events), check authorization again, and claim the
  check (set it in progress) before reviewing, so two runs never review the
  same commit.
- The sweep completes a check queued longer than `ci.timeout` as *skipped*,
  "CI did not report within <timeout>" (for example a first-time
  contributor's CI run awaiting approval), and a check left in progress for
  4 hours as *neutral*. A new push completes the previous commit's queued
  check as *skipped*, "Superseded by a newer push". A queued check therefore
  always ends as *success*, *skipped* or *neutral* (I-2 #1).
- Dispatching the workflow by hand has an `ignore-ci` box to review without
  waiting.
- The run record stores when the head commit was first seen, when CI
  completed and what resumed the review (`run.waiting`, A-6).

Cost when unused: every CI workflow completion for a PR head or push and
every non-pending commit status starts a short `review-bot` run whose gate
finds nothing waiting, and the sweep runs every 30 minutes. A repository
that never waits for CI can delete the `workflow_run`, `status` and
`schedule` triggers from its copy of the workflow; a repository that does
can narrow `workflow_run.workflows` to its CI workflow names (it must never
match `review-bot` itself).

## Private repositories

The reviewer's history tools (`git_log`, `git_blame`, `git_show`) and issue
search call the GitHub API with the review job's token (C-4). On a private
repository that token also needs **`contents: read`** and **`issues:
read`**. Neither lets the job write anything. Choose one:

- Grant them: in your copy of the workflow, uncomment the two lines under
  the review job's `permissions:`; with the App identity, also give the App
  **Contents: read** and **Issues: read** and set the variable
  `REVIEW_BOT_HISTORY_READ` to `true`, so the review job's token requests
  them.
- Or set `REVIEW_BOT_NO_HISTORY` to `true`: the reviewer works without those
  tools and the summary says issue search was not available.

On a public repository nothing is needed.

## The action image

The `gate`, `setup`, `review`, `complete-check` and `remove-label` steps
run in a container. By default it is the **prebuilt image named by digest in
`action/image.lock`** of the pinned action commit (C-4): the job pulls that
one image, Docker verifies it against the digest, and nothing else is
downloaded in the job that holds the model key. While `action/image.lock`
names no digest, or with `REVIEW_BOT_IMAGE=build`, the image is built in the
job from `action/Dockerfile` instead (pinned and checksum-verified
downloads, but downloads). A tag that is not a digest is refused.

Publishing (maintainers of this repository):

1. Run the `action-image` workflow (`.github/workflows/action-image.yml`) on
   the default branch at the commit to release. It builds amd64 and arm64
   images without cache, pushes `ghcr.io/<owner>/review-bot-action` with
   BuildKit provenance and an SBOM, adds a GitHub artifact attestation, and
   prints the line for `action/image.lock`.
2. Commit that line to `action/image.lock` and change nothing else the image
   contains (`src/`, `pi-review/`, `package*.json`, `action/Dockerfile`,
   `action/tools.json`, `action/install-tools.mjs`, `action/debs.json`,
   `action/fetch-debs.mjs`): the image *is* the bot's code, so any such
   change needs a new image.
3. Make the package public (or readable by the consuming organizations) and
   pin consumers to that commit.
4. Anyone can check it: `gh attestation verify
   oci://ghcr.io/<owner>/review-bot-action@sha256:<digest> --owner <owner>`.

The image has `git` for the setup job's git package sources: Debian packages
from `snapshot.debian.org` URLs pinned with their SHA-256 in
`action/debs.json`, installed with `dpkg` (no `apt-get`); git's CA bundle is
Node's built-in root certificates. To update them, run
`action/update-debs.sh [<snapshot timestamp>]` (Docker and network), which
checks each file against Debian's signed index, and publish a new image.

## Time limits

Each job has `timeout-minutes`. The review step stops the review a minute
before its own limit, so the pipeline can complete its check and write its
record; the always-run step then completes the check as *neutral* if
anything is still open (S-9). Within the review, every model step has its own
time, idle and turn limits and the run has a spend cap.

## What you get

- The check run `ai-review/<name>` on the head commit: `success` (reviewed),
  `skipped` (not authorized, draft, opted out, not onboarded, already
  reviewed, CI failed, CI did not report, superseded) or `neutral` (could
  not complete; the PR proceeds to humans). While waiting for CI it is
  `queued`.
- One review per run with event `COMMENT` (never an approval), thread
  replies on earlier findings, and resolution of its own verified-fixed
  threads.
- A workflow artifact `review-bot-record-<name>-pr<N>-<run id>-<attempt>`
  with the run record (`08-record.json`), the stage files and, when a role
  ran codemode, `scripts.json`: each script's source (secrets scrubbed,
  size capped), outcome and nested tool calls, enough to replay it against
  the head SHA in the record. Scripts can quote PR code. It is the only
  thing the review job writes besides the PR (A-7); the harvest job collects
  it later.
- When the gate completes the check itself (not authorized, CI failed or
  timed out, superseded by a push, or a review that died long ago), a
  workflow artifact `review-bot-record-<name>-gate-<run id>-<attempt>` with
  one run record per check it completed. Its `run.result.skipKind` says
  which, and it has no model steps.

## Harvest: run records and outcomes (R-3)

The review job keeps its records only as workflow artifacts, which expire
(90 days by default). The harvest workflow copies them into a **reports
repository**, one per organization, and stores what happened to each
published finding (A-7, L-2). It runs no model, posts nothing on PRs and
checks out nothing from them.

There are three ways to run it; each harvests into the same layout, so
they can be mixed, but use only one for a given repository (two writing
the same files can conflict on push):

- **In each reviewed repository** (below): `workflows/review-bot-harvest.yml`
  with the repository's own `GITHUB_TOKEN`. Also runs when a PR closes.
- **From the reports repository** ([below](#harvest-from-the-reports-repository)):
  one scheduled workflow harvests a list of repositories with a read-only
  App token. Nothing to install in the reviewed repositories.
- **From a workstation** ([below](#harvest-from-a-workstation)): the
  `review-bot harvest` command with your own token, into any directory, for
  as many repositories as you can read, in any organizations.

1. Create the reports repository in the same owner as the reviewed
   repository, for example `review-reports`, with a default branch.
2. Install a GitHub App on that repository only, with **Contents: write**.
   It can be the review App if that is acceptable to you; a separate App
   keeps write access to the reports away from the review job.
3. Copy `workflows/review-bot-harvest.yml` to
   `.github/workflows/review-bot-harvest.yml` (the sync tool does this) and
   set the action's commit SHA as in the review workflow.
4. Set:

| Name | Kind | Meaning |
|---|---|---|
| `REVIEW_BOT_REPORTS_REPO` | variable | The reports repository's name (without owner). Unset: the job does not run |
| `REVIEW_BOT_REPORTS_APP_ID` | variable | The App from step 2 |
| `REVIEW_BOT_REPORTS_APP_PRIVATE_KEY` | secret | Its private key |
| `REVIEW_BOT_HARVEST` | variable | `off` stops the job without a PR (L-8) |
| `REVIEW_BOT_HUMAN_LABEL` | variable | The label that hands a PR to people, for the timings; default `review/human`. Only the label counts: a review request is not the hand-over (Q-18) |

It runs daily, when a PR closes, and by hand (with an optional `since` time
to backfill, up to the artifacts' retention). Each run:

- lists this repository's artifacts named
  `review-bot-record-<name>-…` since the last harvest, and takes only those
  uploaded by `.github/workflows/review-bot.yml` on `pull_request_target`,
  `workflow_run`, `status`, `schedule` or `workflow_dispatch`. Anything else
  with that name, for example from a fork PR's own `pull_request` workflow,
  is refused and listed in the log (H-77);
- reads the review threads of every PR it found records for, and of PRs
  that were open last time, and derives each finding's outcome: a reply
  starting `[wrong]`, `[intentional]` or `[not-worth-it]` by a person; the
  bot's own "Verified fixed"; a thread resolved after its lines changed
  (`fixed`) or without a change (`unlabelled`). Open threads have none yet;
- reads each of those PRs' timeline (ready for review, labels, review
  requests, reviews, pushes, merge) and computes its metrics record
  (O-1): runs, rounds, cost (marked incomplete when a step, such as an ACP
  agent's, reported no usage), comments by tag, outcomes, human threads,
  missed findings and timings;
- writes, under `review-bot/<owner>/<repo>/<name>/` in the reports
  repository: `runs/pr-<N>/<run id>-<hash>.json` (with `.scripts.json` when
  codemode ran), `outcomes/pr-<N>.json`, `metrics/pr-<N>.json` and
  `harvest.json`, the cursor;
- commits and pushes only when something changed.

The job's `GITHUB_TOKEN` has `actions: read` and `pull-requests: read` on
the reviewed repository; the reports App token is used by the checkout and
the push steps only and never reaches the container. Run records can quote
PR code (in saved scripts) and hold review text, so give the reports
repository the visibility of the most private repository it collects from.

### Harvest from the reports repository

`workflows/review-bot-reports-harvest.yml` goes into the reports repository
itself, as `.github/workflows/review-bot-harvest.yml`. It runs daily and by
hand (with optional `repos` and `since` inputs) and harvests every listed
repository of the reports repository's owner into `review-bot/`.

1. Install a GitHub App on the repositories to harvest with **Actions:
   read** and **Pull requests: read**. The workflow asks for a token with
   only those two permissions on only the listed repositories, so an App
   that has more (the review App, for example) also works.
2. In the reports repository, allow the workflow's `GITHUB_TOKEN` to write
   (Settings → Actions → General → Workflow permissions, or leave the
   default and rely on the job's `contents: write`). It commits the store.
3. Set, in the reports repository:

| Name | Kind | Meaning |
|---|---|---|
| `REVIEW_BOT_HARVEST_REPOS` | variable | Repository names of the same owner, separated by commas, spaces or newlines. Unset: the job does not run |
| `REVIEW_BOT_HARVEST_APP_ID` | variable | The App from step 1 |
| `REVIEW_BOT_HARVEST_APP_PRIVATE_KEY` | secret | Its private key |
| `REVIEW_BOT_REVIEW_WORKFLOW` | variable | The review workflow file in those repositories, if not `.github/workflows/review-bot.yml` |
| `REVIEW_BOT_HARVEST` | variable | `off` stops the job (L-8) |
| `REVIEW_BOT_HUMAN_LABEL` | variable | As in the per-repository harvest |
| `REVIEW_BOT_NAME`, `REVIEW_BOT_IMAGE` | variable | As in the review workflow |

The App token reaches only the harvest container; the checkout and the push
use the reports repository's own `GITHUB_TOKEN`, which never reaches the
container. A repository the App cannot read fails on its own (the job ends
with an error after the others are stored). Outcomes still being discussed
when a PR closes are picked up by the next daily run: the harvest re-reads
the PRs that were open last time.

### Harvest from a workstation

The same command runs outside Actions, for example to collect the
repositories of several organizations that share a stack (controller-runtime
operators, say) into one store, so that a `[wrong]` in one can inform the
others' guidelines (L-1, level 5):

```bash
GH_TOKEN=$(gh auth token) node src/cli/main.ts harvest --store ~/review-store \
  --repo k8ssandra/cass-operator --repo k8ssandra/k8ssandra-operator --repo other-org/some-operator
```

- The token needs read access to each repository's Actions artifacts and
  pull requests. A user's token is accepted here, and only here: the harvest
  client refuses every request that is not a read (REST other than GET, a
  GraphQL mutation), so a broad `gh` token cannot be used to write (C-5,
  H-79). A fine-grained token with Actions: read and Pull requests: read on
  those repositories is the narrower choice.
- `--repo` repeats; `--name` and `--workflow` apply to all of them. A
  repository that cannot be read is reported and skipped; the exit code is 1
  and the others are stored. The JSON report on stdout has one entry per
  repository.
- `--store` can be a checkout of the reports repository or any directory.
  Records are kept per `<owner>/<repo>/<name>/`, so repositories never
  overwrite each other. A store that spans organizations is outside the
  per-organization rule of A-7: it is yours to keep private.
- Artifacts expire (90 days by default), so harvest at least that often.

### The Loop A report

`review-bot report` turns a store into the weekly report (E-3, O-1
"Aggregates"): per repository and ISO week, PRs merged and closed, rounds
to pass, cost per PR and per published Important finding, outcome shares,
the share of PRs with nothing to fix, missed findings per PR, and the PR
timings, broken down by served models and method-skill hash. It reads only
the store's metrics and outcome records: no token, no network.

```bash
node src/cli/main.ts report --store ~/review-store --since 2026-11-01 > report.md
node src/cli/main.ts report --store ~/review-store --repo k8ssandra/cass-operator --format json
```

- Default: every repository in the store with this reviewer's (`--name`)
  data. `--since` starts at the Monday of the ISO week it falls in.
- A PR belongs to the week it was merged or closed in; open PRs are only
  counted in an "open now" line. The definitions are in
  [10-metrics.md](plan/10-metrics.md#aggregates) ("As built").
- The same store gives the same output, byte for byte, so the report can
  be committed next to the store and diffed.
- With auto-merge rules in shadow ([below](#auto-merge-rules)), an
  "Auto-merge rules, shadow" table per repository: for each rule, the
  ended PRs it would have merged, how many were clean (no change request,
  no person's thread, no revert after the verdict) and which were not.
- Everything taken from the store (model ids, hashes, paths of missed
  findings, which come from PR threads) is shown as inert code, so the
  Markdown is safe to post in an issue (H-51). The learn job will post it
  to its report issue (L-4); until then, post it by hand.

### Prometheus series (R-7)

`review-bot metrics` writes the O-5 series
([10-metrics.md](plan/10-metrics.md#o-5--prometheus-series)) from the
store alone, as an OpenMetrics text file: runs, steps, cost, tokens,
findings by status, per-PR outcomes, missed findings, rounds and timings,
labelled by repository and reviewer, never by PR, person or path.

```bash
node src/cli/main.ts metrics --store ~/review-store --out metrics/main.prom
GH_TOKEN=$(gh auth token) node src/cli/main.ts harvest --store ~/review-store --repo o/r --metrics-out ~/review-store/.metrics/main.prom
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$TOKEN" node src/cli/main.ts metrics --store ~/review-store --out m.prom --otlp https://prometheus.example/api/v1/otlp/v1/metrics --instance o/reports
```

- In the harvest workflows, set the variable `REVIEW_BOT_METRICS` to
  `true`: the action writes `.metrics/<name>.prom` in the store after the
  harvest, with that run's harvest-health gauges, and the workflow commits
  it with the store. Anything that reads the reports repository can serve
  or collect the file. With the gauges the file changes on every harvest.
- The same store gives the same file; an unchanged file is not rewritten.
- `--otlp` also pushes the series as OTLP/HTTP JSON, for example to
  Prometheus started with `--web.enable-otlp-receiver`. https only (http
  for localhost); credentials go in `OTEL_EXPORTER_OTLP_HEADERS`, never in
  the URL. The workflows do not push: add the step and its secret yourself
  if you want it. A failed push exits 1; the next export sends everything
  again.

### The review console (R-8)

`review-bot console` builds a read-only console of the store as static
pages: an index of organizations and repositories; per repository every
table of the Loop A report, the auto-merge shadow table, its PRs and every
number of the report raw ("All numbers"); per PR its timeline, numbers,
runs with their auto-merge verdicts, findings with their outcomes and
missed findings. Like `report`, it reads only the store: no token, no
network, and the same store gives the same files.

```bash
node src/cli/main.ts console --store ~/review-store --out ~/review-console
```

- `--out` must be empty or absent; it gets `index.html`,
  `repos/<owner>/<name>/index.html`, `repos/<owner>/<name>/pr-<n>.html`
  and `console.json` (the data the pages show).
- Open `index.html` in a browser. The pages have no script and link only
  to each other; text from PRs, the model and replies is escaped (H-51).
- It shows no more than the store holds, so share it only with those who
  may read the reports repository (C-7). The reports repository's
  workflow builds it as an artifact ([below](#the-console-workflow)).
- Rules cannot be edited from it: change them by a PR to the rules
  repository (R-9).

### The console workflow

`workflows/review-bot-console.yml` goes into the reports repository, as
`.github/workflows/review-bot-console.yml`. After each run of the
reports repository's harvest workflow (`review-bot-harvest`), and by
hand, it builds the console from `review-bot/` and keeps it as the
`review-bot-console-<name>` artifact for 14 days: download it and open
`index.html`.

- The build job has `contents: read` on the reports repository and no
  secret; its container has no token and no network.
- **GitHub Pages is off by default** (C-7). Set `REVIEW_BOT_CONSOLE_PAGES`
  to publish the same pages:
  - `public`: only while the reports repository is public; its store is
    public already.
  - `private`: only while it is private, and only when its Pages site is
    private too (GitHub Enterprise Cloud's access-controlled Pages). On
    other plans a private repository's Pages site is public: do not set
    it there.
  - Then enable Pages for the repository with "GitHub Actions" as the
    source. The Pages job has only `pages: write` and `id-token: write`.
- `REVIEW_BOT_CONSOLE=off` stops it.

### The learn report

`review-bot learn report` is the learn job's deterministic part (L-4 steps
1–3): it clusters the store's finding outcomes by outcome, category, cited
`REVIEW.md` rule and place (first directory and kind of file), and missed
issues by place, and says for each cluster what L-4 would propose (a "Don't
flag" or "Focus on" line, demoting to Nit, or a deterministic check). Like
`report`, it reads only the store: no token, no network.

```bash
node src/cli/main.ts learn report --store ~/review-store --repo k8ssandra/cass-operator > learn.md
node src/cli/main.ts learn report --store ~/review-store --since 2026-09-01 --format json
```

- A cluster counts when it spans at least `--min-prs` PRs (default 3).
  Only maintainers' replies count; contributors' are listed as not counted
  (L-8). A `fixed` counts whoever decided it.
- `--server-url` (default `GITHUB_SERVER_URL`, else `https://github.com`)
  is used for links to the PRs and threads.
- With `--review-md` (a copy of the repository's `REVIEW.md` from its
  default branch; `owner/name=<file>` when several repositories are in the
  report) it adds L-6's data: per line, how often findings cited it and
  their outcomes, lines not cited in `--prune-days` (default 90) as prune
  candidates, citations that match no line, and a spot-check of the newest
  reviews with the lines they applied. Owners decide what to prune.
- Suggested actions are only suggestions: the report proposes nothing by
  itself. Reply reasons and paths are shown as inert code (H-51).
- **Shared lessons** (L-3 level 5): the same kind of comment (outcome,
  category, place; the cited rule is not compared) at the threshold in two
  or more repositories, or missed issues at the same place, are listed
  once, with each repository's cluster. `--rules-repo owner/name` names the
  organization's [rules repository](#central-rules) as where they land
  (`org/REVIEW.md`); the learn workflow passes `REVIEW_BOT_RULES_REPO`.

### The learn workflow (R-5)

`workflows/review-bot-learn.yml` goes into the reports repository, as
`.github/workflows/review-bot-learn.yml`. It runs weekly and by hand (with
optional `repos` and `since` inputs) over the repositories the harvest
lists. For each one it runs `learn report --from-github`, commits the
result to `review-bot-learn/<owner>/<repo>/<name>/` (`learn.json`,
`learn.md`, the Loop A `report.json`, and `issue.md`), and posts
`issue.md` as that repository's **report issue in the reports
repository**, labelled `agent/review-learn`: created once, then edited in
place. An issue people closed is edited but stays closed. It opens no PR.

1. Install a GitHub App on the reviewed repositories with **Contents:
   read** and **Issues: read** (the job reads `REVIEW.md` from each
   default branch and lists the `agent/review-learn` PRs, to measure their
   acceptance, L-8). The token it asks for has only those.
2. Set, in the reports repository:

| Name | Kind | Meaning |
|---|---|---|
| `REVIEW_BOT_HARVEST_REPOS` | variable | The repositories, as for the harvest (or the `repos` input) |
| `REVIEW_BOT_LEARN_APP_ID` | variable | The App from step 1 |
| `REVIEW_BOT_LEARN_APP_PRIVATE_KEY` | secret | Its private key |
| `REVIEW_BOT_LEARN` | variable | `off` stops the job (L-8) |
| `REVIEW_BOT_NAME`, `REVIEW_BOT_IMAGE` | variable | As in the review workflow |

The App token reaches only the `report` job's container, which mounts the
store read-only and writes only its output directory. The reports
repository's `GITHUB_TOKEN` is used with `contents: write` by the checkout
and push of that job, and with only `issues: write` by the separate
`publish` job, whose container posts the issues. No token can write to a
reviewed repository.

**Learn PRs** (L-4 step 7) are off until the owner trusts the proposals
(L-8 "report-only start"). Set `REVIEW_BOT_LEARN_PRS=on` and give the App
**Contents: write**, **Pull requests: write** and **Issues: write**; the
workflow's `propose` job then opens a PR from `agent/review-learn/<id>` for
each proposal in the store that a replay validated (`learn validate`,
below), at most `REVIEW_BOT_LEARN_MAX_OPEN` (default 2) open at a time.
Close a learn PR to reject it: it is not proposed again. The token cannot
be limited to `agent/*` branches; protect the default branch with a
ruleset if the App must never write it (Q-57). The App opens the PR, so the
repository's CI runs on it (C-5).

A proposal whose target is the [rules repository](#central-rules)
(`org/REVIEW.md`, or a repository's `repos/<name>/REVIEW.md`) becomes a PR
there. With `REVIEW_BOT_RULES_REPO` set, the `propose` job's App token also
covers the rules repository (install the App there with the same write
permissions), and `learn propose --rules-repo` opens PRs there only for
that repository; the budget there is counted separately.

Run the same report on a workstation with a user's token (it only reads):

```bash
GH_TOKEN=$(gh auth token) node src/cli/main.ts learn report --store ~/review-store \
  --repo k8ssandra/cass-operator --from-github --out ~/learn-out
```

### Drafting `REVIEW.md` edits (optional)

`review-bot learn draft` is L-4's optional model part. For each cluster at
the threshold whose suggested action is a `REVIEW.md` line, a `learner`
model proposes one list item to add, replace or delete; the bot checks
that it applies and stores it in the store as
`<owner>/<repo>/<name>/learn/proposals/<cluster id>.json`. It reads the
repository's `REVIEW.md` from a file or, with `--from-github`, from the
default branch (read-only, a user's token works).

```bash
node src/cli/main.ts learn draft --store ~/review-store --repo k8ssandra/cass-operator \
  --review-md ~/src/cass-operator/REVIEW.md --model openrouter/<model id> --max-drafts 2
```

- There is no default model (P-4). `--agent-dir` adds an operator's
  `models.json` providers; the key comes from the environment, as for a
  review. Each draft is capped at `--max-cost` (default 0.50 USD).
- The learner gets the cluster and `REVIEW.md` in its prompt and no tools
  but `submit_proposal`. Reply text is untrusted data to it.
- A drafted proposal is only a file. Validation by replay and a PR are the
  next steps; the model never decides what is merged (Q-7).
- Central rules (R-9): `--rules-repo owner/name --target org|repo` drafts
  an edit of the rules repository's `org/REVIEW.md` or
  `repos/<name>/REVIEW.md` instead (`--review-md` is then a copy of that
  file). With `--from-github --rules-repo` alone, a repository that has no
  `REVIEW.md` of its own is drafted against its central file. A lesson for
  `org/REVIEW.md` applies to every repository: draft it from one of the
  repositories the learn report's shared lessons name.

### Validating a proposal by replay

`review-bot learn validate` replays a drafted proposal's source PRs (L-4
step 6) the way `review-bot eval` replays a corpus
([running-eval.md](running-eval.md)): `baseline` with the repository's
current knowledge, `candidate` with the edited `REVIEW.md`.

```bash
node src/cli/main.ts learn validate --store ~/review-store --repo k8ssandra/cass-operator \
  --proposal 3f2a9c0d1e7b --knowledge-dir ~/src/cass-operator --variants learn-variants.json \
  --out ~/learn-validate/3f2a9c0d1e7b --runs 3
```

- `--knowledge-dir` is a checkout of the default branch (only `AGENTS.md`,
  `REVIEW.md` and `.review/` are read); its `REVIEW.md` must be the one the
  proposal was drafted against, else draft again.
- `--variants` names the models, as for `eval`: one variant for both
  sides, or two (baseline first). Its `knowledge` for the repository is
  replaced.
- The verdict (`pass`, `fail` or `inconclusive`, with reasons) is stored in
  the proposal; `--out` gets the corpus, the eval report (`eval.md` for the
  PR's reviewer, E-5) and `validation.json`. Commit the store's proposal
  file so the learn workflow can open its PR.
- It reads the PRs with `gh` and runs the pipeline like `eval`: keep it away
  from tokens that can write.
- A proposal for the rules repository takes `--rules-dir`, a checkout of
  the rules repository at the commit drafted against, and `--rules-ref
  owner/name@<sha>`, instead of `--knowledge-dir`. Both sides read those
  rules; `candidate` has the edited target file. The replayed PRs keep
  their base trees' own knowledge.

### Promotion to checks (R-6)

`review-bot learn checks` looks at what could move from the model to the
repository's CI (L-5). From the store alone it counts the saved codemode
scripts of the reviews (`scripts.json`, A-6) by class (detector, one-off
search, other, not replayable) and lists each check candidate of the learn
report (fixed findings, mostly marked mechanizable, over 3 PRs) with the
scripts that produced its findings.

```bash
node src/cli/main.ts learn checks --store ~/review-store --repo k8ssandra/cass-operator > checks.md
```

With `--repo-dir` (a local clone that holds the reviewed heads: `git fetch
origin 'refs/pull/*/head:refs/remotes/pr/*'`) it adds fixtures from
history for each candidate: the flagged lines at the reviewed head (must
flag) and the same file at the PR's next reviewed head (must not flag).
The trees are extracted under `--work` (default a temporary directory) and
only read.

`--replay` then replays each detector script behind a candidate on those
trees with pi's replay, without a model (`codemode` with `grep`, `find`
and `ls` only, read-only), and says whether it *holds*: it reports every
flagged line and none of them in the fixed versions. The scripts are
model-written and read PR content, so run this where you run `eval`, with
no token and no model key in the environment.

`--build` makes a **check proposal** from each detector that held (L-5): a
shell script for the repository's CI under `.review/checks/<id>/`
(`check.sh [root]` exits 1 on a hit and prints how many files it checked),
the flagged and fixed files as `must-flag/` and `must-not-flag/` fixtures,
and `test.sh`, which must see the check fail on the first and pass on the
second. The bot runs the check in-process on the fixtures and over
`--default-ref` (default the clone's `HEAD`) and lists the hits there as
probable false positives. The proposal, with the cited `REVIEW.md` line to
delete, is stored as `learn/checks/<id>.json`; commit it to the reports
repository so the learn workflow can open its PR.

With learn PRs switched on, the workflow's `propose` job opens a PR for
each ready check proposal too: it adds `.review/checks/<id>/` and removes
the `REVIEW.md` line the check replaces, within the same budget. The PR
does not touch CI: add `sh .review/checks/<id>/test.sh && sh
.review/checks/<id>/check.sh` to the check command and CI (push to the PR's
branch) before merging, or the line goes with nothing in its place.

## Security

The PR's content is untrusted input: its files, `go.mod`, description,
commit messages and comments. The design assumes prompt injection will
sometimes succeed against the model and makes that harmless (C-3). No job
checks out the PR, and nothing from the PR is executed anywhere.

### What each job can and cannot do

| Job | Secrets | Token permissions | Can | Cannot |
|---|---|---|---|---|
| `gate` | none with `GITHUB_TOKEN`; the App private key with the App identity | contents: read, pull-requests: read, checks: write, statuses: read, actions: read; with a private rules repository a second App token, contents: read on that repository alone, used only by the container that fetches the rules | Read PR metadata, collaborators' permission levels, label events, `.review/review-bot.yaml` at the base SHA, and the CI results of the head commit; create a *skipped* or *queued* check, and complete a queued one; read the rules repository's default branch | Read any PR file content other than through the API metadata above; post comments; change labels; run anything from the PR; write the rules repository |
| `remove-label` | as `gate` | pull-requests: write | Remove the authorization label | Anything else; it runs nothing from the PR |
| `prepare` | **none**, ever (always `GITHUB_TOKEN`) | contents: read | Download the base and head trees as tarballs; run `go mod download` on a copy of the head's `go.mod` | Write to the PR, the repository, the Actions cache or any secret; build, test or `go generate` |
| `setup` | **none**, and no token | none | Download the packages the agent directory lists (registries, git hosts) with lifecycle scripts off; upload the result | Read the PR or anything from it; post anything; run install scripts |
| `review` | the model provider key (review step only); the App private key with the App identity | pull-requests: write, checks: write; on private repositories with the history tools also contents: read, issues: read | Post one review, thread replies, resolve its own threads, the check; upload the run record | Push, merge, approve, change labels, read other secrets, write to the repository or storage, run anything from the snapshot |
| `state` ([PR state workflow](#the-pr-state-workflow)) | none; the App private key only to read a private rules repository | contents: write, pull-requests: write, checks: read, statuses: read, actions: read | Read PRs, their commits, diff, checks and threads; add and remove `review/human`; approve and merge a PR, or turn auto-merge on, under a rule with `mode: act`; turn off auto-merge it turned on and dismiss its own approval | Bypass branch protection; approve without a rule; run a model; run anything from the PR; touch a person's auto-merge or approval |
| `learn` report (reports repository) | the learn App's private key | its App token: contents: read, issues: read on the listed repositories; the job's `GITHUB_TOKEN`: contents: write on the reports repository, for checkout and push only | Read the store, each repository's `REVIEW.md` and learn PRs; write the report files | Write to a reviewed repository; run a model; run anything from a PR |
| `learn` publish (reports repository) | none | issues: write on the reports repository | Create and edit its own report issues | Anything else |
| `learn` propose (reports repository, `REVIEW_BOT_LEARN_PRS=on`) | the learn App's private key | its App token: contents: write, pull-requests: write, issues: write on the listed repositories; the job's `GITHUB_TOKEN`: contents: read | Read the store; create `agent/review-learn/<id>` branches, commit `REVIEW.md` there, open and label learn PRs | Write the default branch (by its code; see Q-57), run a model, run anything from a PR |

### The review job

- The snapshot arrives as an artifact from `prepare`. It is extracted by a
  validating extractor in a container with **no network and no
  credentials**: only files, directories and symlinks; no `..` or absolute
  paths; nothing written through a symlink; files read-only; size capped.
- The review container gets the snapshot **read-only**, runs as a non-root
  user with a read-only root filesystem, no capabilities and
  `no-new-privileges`. Its environment holds only the GitHub token and the
  provider keys named in the action's `provider-env` (never a GitHub token).
- The model never receives the GitHub token: publishing is code (P-3). Its
  tools are read-only and confined to the head, base and module-cache roots,
  with symlinks resolved; there is no shell and no network tool (C-3).
- pi runs isolated (C-3a), started by `review-bot launch` as the command
  `/review-bot` (`-ne -e <pi-review>`, `--no-approve`, `--offline`, stdin
  closed) from an empty working directory: untrusted project settings, no
  context files, the operator's agent directory (or an empty one) and only
  the packages it lists. The snapshot is
  extracted where no `.git`, `AGENTS.md` or `CLAUDE.md` exists in any
  parent. The repository's `AGENTS.md` reaches the model from the **base**
  branch as delimited data, never as instructions to pi.
- **No downloads at review time.** The operator's packages come from the
  `setup` job. `rg` and `fd` (pi's search) and `gh` (the read-only history
  tools) are built into the action image from pinned release assets verified
  by SHA-256; `PI_OFFLINE=1` stops pi from fetching
  binaries or refreshing its model catalog. The image itself is the
  prebuilt one pinned by digest in the action commit
  ([above](#the-action-image)); without one, it is built at the start of
  each job: base image pinned by digest, npm dependencies from the lockfile
  with `--ignore-scripts`, no `apt-get`.
- The PR cannot reconfigure the bot: `REVIEW.md`, `AGENTS.md`, guidelines and
  `.review/review-bot.yaml` are read from the base SHA (D-7).
- The run is pinned to what the gate authorized: `prepare` fetches the head
  SHA the gate saw, and the review refuses a snapshot whose SHAs differ from
  the PR's current head (it completes *neutral*; the newer push's own run
  reviews the new head).
- Worst case, a fully subverted model emits bad findings: they still pass
  mechanical grounding and limits and are posted as comments by an identity
  that cannot approve.

### `go mod download` on an untrusted `go.mod`

`prepare` is the only place PR-controlled input reaches a tool that acts on
it. `go mod download` does not compile or run code from the modules it
fetches, but `go.mod` decides **which** modules are fetched and from where.
The step is hardened as follows (C-4):

| Setting | Effect |
|---|---|
| `GOPROXY=https://proxy.golang.org` only (no `,direct`) | Modules come from the proxy as zip files. Direct mode would run `git`/`hg`/`svn`/`bzr` against attacker-chosen URLs, the historical code-execution route |
| `GOVCS=*:off` | The same, enforced a second way |
| `GOSUMDB=sum.golang.org`; `GONOSUMDB`, `GONOSUMCHECK`, `GOPRIVATE`, `GONOPROXY`, `GOINSECURE` empty | Every module is verified against the public checksum database |
| `GOTOOLCHAIN=local` | A `toolchain` or `go` line cannot download and run another Go |
| `GOFLAGS=-mod=readonly`, on a scratch copy | `go.mod`/`go.sum` are never rewritten, and the packed head tree is exactly what was fetched |
| `GOWORK=off` | A `go.work` in the PR is ignored |
| `env -i`, empty `HOME`, `GOAUTH=off` | No GitHub token, `.netrc` or credential helper is visible to `go` |
| `cache: false` on `setup-go`, no `actions/cache` | A `pull_request_target` job can write the base branch's cache scope; this one never does |
| Time limit and size cap | Bound bandwidth, disk and artifact size |

What remains: the PR chooses which public module versions are downloaded
(bandwidth and disk, bounded by the limits), and the runner has no
operating-system egress filter, so "network limited to the module proxy" is
enforced by `go`'s configuration, not by a firewall. The job holds no secret
and a read-only token, so there is nothing to exfiltrate. Private modules
cannot be fetched; the review then runs without a module cache and says so in
the log and the job summary.

### Known limits

- With the App identity, `gate` and `remove-label` hold the App private key
  (to mint a scoped token). Neither job runs anything from the PR. With
  `GITHUB_TOKEN` they hold no secret at all.
- A package that replaces one of the bot's tools is recorded in the run
  record and listed in the review summary. A replacement that reads an
  argument other than `path` is not confined.
- `reviewBot.codemode.models: true` lets scripts call models outside
  `enabledModels`, and their cost counts only when the script ends; leave it
  off unless you need it.
- An agent directory containing `AGENTS.md`, `SYSTEM.md` or
  `APPEND_SYSTEM.md`, or overlapping a read root, is refused.
- A package listed in the agent directory's `settings.json` that is not
  installed stops the review as a configuration error (exit 1).
- Until `action/image.lock` names a published digest, the action image is
  built in each job: its downloads are pinned and verified, but they happen
  in the job.
- Waiting for CI trusts check names. A fork PR's own `pull_request`
  workflow can create a check run with any job name, including a required
  one, and so make the bot review before the real CI finished (it cannot
  make the bot do anything else; authorization is checked separately). The
  expected app of a required check is not compared.
- A cancelled or timed-out review job (SIGTERM reaches pi through the
  container's init and `review-bot launch`) completes its check as
  *neutral* and writes the run record, but does not post the findings it
  already had. The run's own deadline, a few minutes inside the step's
  limit, does post a partial review.
- A module that leaves a timer or file watcher running would keep pi alive
  after the run; the command ends the process 5 seconds after the run is
  published (seen with a real package).
- When two open PRs share a head commit, a CI result resumes one of them;
  the other is resumed by the next sweep.
- Labels other than the authorization label start no job and cancel
  nothing. The authorization label applied to a PR whose author already has
  write access is ignored by the gate, but it shares the PR's concurrency
  group, so it cancels a review in flight for that PR; the always-run step
  completes that check as *neutral*. Push or dispatch to review again.

## An ACP agent in the action

A role can run on an external agent over the Agent Client Protocol
(`acp/<name>`, see [running-dry-run.md](running-dry-run.md#using-an-acp-agent-instead-of-openrouter))
in the action too:

- **Install the agent with the agent directory.** Pin it as a dependency in
  the agent directory's `package.json` and lockfile. The setup job installs
  it with lifecycle scripts off, in a job with no secret and no token
  permission. It is not loaded as a pi package unless `packages` lists it.
  Binaries its packages ship prebuilt, such as `@vscode/ripgrep`'s `rg`,
  stay executable in the agent directory (owner-executable files become
  read-only 0555, never setuid); install scripts never run, so a helper an
  install script would download is missing. The snapshot's files are never
  executable.
- **Define it in a file in the agent directory** and name that file with
  the action's `acp-config` input. The review passes it as `--acp-config
  /agent/<file>`, so the agent's paths start at `/agent`, for example
  `{"agents": {"<name>": {"command": "/usr/local/bin/node", "args":
  ["/agent/node_modules/<package>/<entry>.js", ...]}}}`.
- **Pass its key with `provider-env`,** naming the variable the review step
  sets from a secret. The agent gets the review container's environment
  without GitHub tokens.
- **Set the models to `acp/<name>`** in the `models` input.
- **Leave the spend cap aside.** An agent that reports no cost is not
  counted, so use the review step's time limit instead. For bob, add
  `"usage": "bob"` to its definition: the record then carries bob's own
  cost estimate per step, read from its store after the step and taken as
  US dollars (Q-27), never as billed. Later steps' spend cap counts it
  ([running-dry-run.md](running-dry-run.md#using-an-acp-agent-instead-of-openrouter)).
  The store lives under the agent's `HOME` in the review container, so
  give it a `HOME` that lasts until the step ends.

## A second reviewer: the security pass (R-7)

`workflows/review-bot-security.yml` is the reference workflow with the
reviewer's name fixed to `security`: its own check run
`ai-review/security`, its own markers, run records and store, so its
threads, rounds and outcomes never mix with the main reviewer's. It is
generated from `review-bot.yml` (`node src/ci/reviewer-workflow.ts security`;
any lower-case name works) and is off by default:

1. Vendor it as `.github/workflows/review-bot-security.yml` and pin the
   action as for the main workflow.
2. Write `.review/reviewer-security.md` on the default branch: what this
   reviewer looks for in this repository. Without it every run is skipped
   as not onboarded for `ai-review/security`. The repository's other
   knowledge still applies; the file says what this reviewer adds.
3. Set the variable `REVIEW_BOT_SECURITY` to `true`.
4. Optionally give it its own models, thinking, providers, agent
   directory, spend cap or job limit: `REVIEW_BOT_SECURITY_MODELS`,
   `_THINKING`, `_PROVIDERS`, `_AGENT_DIR`, `_MAX_COST_USD`,
   `_TIMEOUT_MINUTES`. Unset, it uses the main reviewer's.

The second reviewer sees the main reviewer's comments as anyone else's: it
is told not to repeat them, and a Nit on a line the other already commented
on is not posted. Its Important threads block merging through conversation
resolution like the main reviewer's. Harvest it separately, with
`--name security --workflow .github/workflows/review-bot-security.yml`
(the harvest workflows' `REVIEW_BOT_NAME` and `REVIEW_BOT_REVIEW_WORKFLOW`).

## Central rules

Rules kept outside the reviewed repository (R-9): one rules repository per
organization, changed only through merged pull requests, holding

```text
org/REVIEW.md                 every repository of the organization
org/<name>-guidelines.md
org/guards.yaml               guards for auto-merge rules (R-10)
org/automerge.yaml            auto-merge rules (R-10)
repos/<name>/REVIEW.md        one repository, <name> without the owner
repos/<name>/<name>-guidelines.md
repos/<name>/guards.yaml
repos/<name>/automerge.yaml
```

Nothing else is read. The reviewer gets the organization's files first,
then the repository's central ones, then the repository's own `REVIEW.md`,
which wins on conflict. Every level's skip paths apply and the strictest
nit cap holds. A central `repos/<name>/REVIEW.md` onboards a repository
that has no `REVIEW.md` of its own. A guard in any level's `guards.yaml`
holds; a repository's `.review/guards.yaml` adds guards and cannot lift
the organization's ([format](plan/07-roadmap.md#open), Q-67).

To use one:

1. Protect its default branch: changes only through reviewed pull requests
   (D-20). Whoever can push there changes what the bot is told in every
   repository; it is prompt text, never code.
2. Set `REVIEW_BOT_RULES_REPO` to its name (in this repository's owner),
   and optionally `REVIEW_BOT_RULES_REF` to pin a commit.
3. A private rules repository needs the [GitHub App](#identity-github_token-or-a-github-app)
   installed on it as well, with **Contents: read**. The gate mints a token
   for that repository alone and gives it only to the container that
   fetches the rules. Without the App the gate uses its `GITHUB_TOKEN`,
   which reads only a public rules repository.

The gate fetches the files once it decides to review, from the default
branch's head (or the pinned commit), never from a pull request, so a pull
request cannot change the rules its own review uses, not even one to the
rules repository itself. It hands them to the review job as the
`review-bot-rules` artifact; the review mounts them read-only and records
the repository and commit in the run record (`versions.rules`). Locally:
`--rules-dir` and `--rules-ref`
([running-dry-run.md](running-dry-run.md#central-rules)).

## Auto-merge rules

R-10: a rule names a class of PR that could be merged without a person
when the review allows it. The review computes an *eligibility verdict* for
each head and records it in the run record (`run.autoMerge`); it never
approves or merges. Every rule starts in shadow: the verdict is recorded
and nothing on the PR changes, so the harvest can show what the rule
would have merged and what happened to those PRs. A rule with `mode: act`
is carried out by [the PR state workflow](#the-pr-state-workflow).

Rules live in `.review/automerge.yaml` on the base branch, or in the
[rules repository](#central-rules) (`org/automerge.yaml`,
`repos/<name>/automerge.yaml`); every level's rules apply:

```yaml
rules:
  - id: docs
    paths: ["docs/**", "*.md"]   # every changed file must match
    maxFiles: 10
    maxChangedLines: 200
  - id: dependabot-go
    paths: ["go.mod", "go.sum"]
    authors: ["dependabot[bot]"]
    outsideContributors: true
```

- Conditions, all of which must hold: `paths`, `authors` (any of them),
  `labels` (all of them), `maxFiles`, `maxChangedLines`. Use any
  combination, but at least one. `outsideContributors: true` lets in
  authors without write access; `mode` is `shadow` (the default) or `act`.
- A rule means what it says and no more: no kind of file or change is
  treated specially. `paths` looks at names, not at what changed inside.
- `withoutReview: true` lets a rule pass with no model review
  ([below](#merging-without-a-review)).
- Whatever the rules say, a PR is not eligible when: it changes
  `.github/`, `.review/`, any `REVIEW.md`, `AGENTS.md`, `CLAUDE.md`
  or `CODEOWNERS`, or the agent directory; a
  [guard](#central-rules) at any level matches; the check did not complete
  as `success`; an Important finding or a `Needs human:` note was
  published; a thread is still open; or the gate did not see required CI
  pass (so it needs [waiting for CI](#waiting-for-ci)).
- More never-eligible paths: `reviewBot.autoMerge.neverEligible` in
  `settings.json`, a list of globs.
- Outside contributors (GitHub's `author_association` other than owner,
  member or collaborator) are eligible only under a rule with
  `outsideContributors: true`.
- **Publishing (off by default).** With `"reviewBot": {"autoMerge":
  {"publish": true}}` in the agent directory's `settings.json`, the
  `ai-review/<name>` check's summary ends with the verdict:

  ```text
  Auto-merge (R-10):
  - head: <40-hex SHA>
  - verdict: eligible
  - rule: docs (repository, .review/automerge.yaml)
  - mode: shadow
  - guards: 2 checked, none matched
  ```

  Only the operator can turn it on; the base branch's YAML cannot. The PR
  state workflow needs it for every `mode: act` rule but a `withoutReview`
  one. A push makes a new head whose check says nothing until its review
  completes, so eligibility is withdrawn until then.

## The PR state workflow

`workflows/review-bot-state.yml` (R-10 step 5) takes a PR from "the bots
are done" to people, or to its merge under a rule. It calls no model, needs
no key, and is separate from the review.

**It labels a PR `review/human`** when all CI passed on the current head, every
`ai-review/*` check on it finished (*skipped* and *neutral* count, Q-103)
and no Important thread from a bot is unresolved. A review that never
reported is not waited for when a [`withoutReview`](#merging-without-a-review)
rule lists the PR's author, or matches the PR (Q-107). It removes the label when
that stops being true, for example on a push. The label is the job's: one
added by hand is removed again if the PR is not ready.

**It approves and merges a PR** that a rule with `mode: act` lets merge
(Q-105, Q-102): an approving review for the head it checked, then the
merge. GitHub auto-merge is used only when you name checks and the branch
still waits for others; with `all` there is nothing left to wait for. Such a PR gets no `review/human`. The approval says which rule gave
it and that no person looked.

**It does neither, and the PR goes to people,** when something stands in
the way: a failed check, a [guard](#central-rules), a reviewer who requested
changes, a conflict, a branch that also wants a code owner's or a second
approval, or a refusal by GitHub. The job summary says which. (While CI is
still running or has failed, the PR waits and has no label.) If a PR stops
qualifying after the approval, for example by a push, the job turns its
auto-merge off and dismisses its approval. It does not approve the same
commit twice, so dismissing the approval by hand stops the merge.

To install it:

1. Copy `workflows/review-bot-state.yml` to `.github/workflows/` on the
   default branch and set the action references as for `review-bot.yml`, to
   a commit whose `action/image.lock` names an image that has the
   `pr-state` command. Update `review-bot.yml` to the same commit **before**
   adding a `state:` key to `.review/review-bot.yaml`: an older version
   refuses the unknown key and does not review.
2. For rules that act: in Settings → Actions → General, turn on **Allow
   GitHub Actions to create and approve pull requests**. An organization can
   hold it off for its repositories. The setting applies to every workflow
   with `pull-requests: write`. Not needed for the label or shadow rules.
3. Set the variable `REVIEW_BOT_STATE` to `true`. `REVIEW_BOT_HUMAN_LABEL`
   changes the label for this workflow and the harvest.
4. Try it: run the workflow by hand with `dry-run`. The job summary has a
   line per open PR with what it would do and why.

Nothing else is needed. These keys in `.review/review-bot.yaml` on the
default branch change the defaults:

```yaml
state:
  require: all          # all | required | [names], as for ci.require
  label: review/human
  mergeMethod: squash   # default: squash where allowed, else merge
```

`all` is every check on the head, as for [`ci.require`](#waiting-for-ci),
except that a PR no CI runs for goes to people once the bots are done. A
rule never merges such a PR. Without `state.require` the job uses
`ci.require` unless it is `off`, then the variables
`REVIEW_BOT_STATE_REQUIRE` and `REVIEW_BOT_CI_REQUIRE`, then the same keys in
`settings.json`, then `all`. With names, a workflow with a path filter that
does not run stays pending: name only checks that report on every PR.

Permissions, all for the job's `GITHUB_TOKEN`: `contents: write` and
`pull-requests: write` (GitHub needs both to merge; the second also
approves), `checks: read`, `statuses: read`, `actions: read`. The repository's Actions settings must
not cap the token below that. With no `mode: act` rule, `contents: read` is
enough. No GitHub App is needed; the App is used only to read a private
[rules repository](#central-rules).

Limits:

- **What `GITHUB_TOKEN` merges starts no workflow.** The default branch's
  `push` workflows (a build, a deployment) do not run for a PR this job
  merged or set to auto-merge; they run with the next ordinary push, by
  hand, or on a schedule.
- GitHub's "Allow auto-merge" setting is optional. Without it the job waits
  for the branch's required checks and then merges.
- `GITHUB_TOKEN` cannot add a PR to a merge queue. There the merge is
  refused and the PR goes to people.
- Resolving a thread or approving starts no run: the sweep, every 30
  minutes, sees it.
- Do not run it next to another workflow that sets `review/human`.
- An organization's Actions policy can keep Dependabot, or outside
  contributors, from starting workflows ("Actor is not allowed to trigger
  Actions workflows" on the run's page; seen on cass-operator). Their events
  then start nothing. The sweep and a run by hand still handle their PRs.
- Where the branch requires an approval, also turn on its rule "Dismiss
  stale pull request approvals when new commits are pushed". Without it the
  bot's approval stands after a push until the job runs. Where the branch
  restricts who can dismiss reviews, the job cannot withdraw its approval;
  the run then fails and says so.
- `GITHUB_TOKEN` cannot approve a PR that `github-actions[bot]` opened. Such
  a PR goes to people.

### Merging without a review

Dependabot has no write access, so its PRs get no automatic review, and a
rule needs one unless it says `withoutReview: true` (Q-101). It works with any
conditions. This rule merges a bump of Go modules that passed all of CI. On
the default branch, in `.review/automerge.yaml`:

```yaml
rules:
  - id: dependabot-go-modules
    mode: shadow                    # act: approve and merge
    withoutReview: true
    paths: ["go.mod", "go.sum"]     # at any depth; "/go.mod" for the root only
    authors: ["dependabot[bot]"]
    outsideContributors: true       # GitHub counts Dependabot as one
```

Besides the rule's own conditions, the job checks that:

- with `authors`, every commit is by a listed account and has a signature
  GitHub verified, not only the PR (Q-106). To let people add a fix to
  Dependabot's branch, list them too; their commits must be signed.
  Without `authors`, commits are not looked at;
- all CI on this head passed and at least one check really ran; with names in
  `state.require`, each of those ran (*skipped* does not count) and no other
  check failed;
- no thread is open, no [guard](#central-rules) matches, and no review of
  this head is still running.

A push to Dependabot's branch by anyone not listed ends it: the PR goes to
people. What changed inside a file is not checked: any line of `go.mod` may
change, a `replace` included. Leave the rule in `shadow` first. The job summary then says
"eligible under rule dependabot-go-modules (…, shadow)" for each PR it would
have merged. Change `mode` to `act` in a reviewed PR.

To hold back some PRs, add a guard in `.review/guards.yaml`; it always
wins over a rule.

## Knowledge from another repository (prototype)

While a repository has no `REVIEW.md` of its own, the gate can fetch its
knowledge from another repository: the action's `knowledge` input,
`owner/name[@<40-hex SHA>]:<directory>`, names a directory whose
`AGENTS.md`, `REVIEW.md` and `.review/` replace the base branch's.
`knowledge-guidelines` adds files from the same repository and commit, one
path per line, each named `<name>-guidelines.md`, as
`.review/<name>-guidelines.md`.

- It needs `agent-dir`: the gate fetches into the agent directory's
  `knowledge/`, so it travels to the review job with it.
- Give the review step the same `knowledge` value; it then moves
  `knowledge/` out of the agent directory to a read-only mount of its own
  and passes that as `--knowledge-dir`. The agent directory must stay
  outside every read root, so the review refuses knowledge inside it (F-7).
- Without a SHA it is that repository's default branch head when the gate
  runs. Whoever can push there changes what the bot is told; it is prompt
  text, never code.
- The gate's token must be able to read that repository; a public one
  needs nothing extra.

## Trying it

- Run the same pipeline locally, posting nothing:
  [running-dry-run.md](running-dry-run.md).
- In the repository, open a PR as a maintainer, or dispatch the workflow
  with a PR number, and watch the `review-bot` run: the gate's job summary
  says why it reviewed or skipped, and the run-record artifact holds every
  finding, including the dropped ones and why.
