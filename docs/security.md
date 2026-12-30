# Security: threat model and hostile-input testing

This records which attacks on review-bot were considered, which were tried,
what happened, and what is still open. Failures are listed next to successes.

It is a self-assessment by the project (design decisions by the owner; probes
written and run with an AI coding agent). It is not an independent audit or a
penetration test, and it does not show that the bot is free of vulnerabilities.

| | |
|---|---|
| Last updated | 2026-11-23, after merging R-1a step 4b |
| Code assessed | `87d71b2`; the merged fixes at `fe4871f` and `9b4b027`; step 2b at `1ed7180`; step 3 at `53589c9`; step 4b at `8deef7b` |
| Environment of the probes | macOS (Darwin 24.6.0), Node 24.15.0, git 2.50.1, pi 1.5.2. Fake models and fake secrets |
| Test suite | `87d71b2`: 343 tests, 343 passed. `fe4871f`: 665 tests, 665 passed. `9b4b027`: 2882 tests, 2882 passed. `1ed7180`: 2917 tests, 2917 passed. `53589c9`: 2937 tests, 2937 passed. `8deef7b`: 2983 tests, 2983 passed. 0 skipped in all |
| Not exercised | Linux, the Docker image, a live GitHub workflow, third-party pi modules. A real model saw a planted `AGENTS.md` once, in the R-0 spike; no other attack was tried on a real model |

The rules are in the plan ([C-3, C-3a, C-4](plan/06-ci-and-security.md#c-3--trust-model)).
This file is the evidence for them.

## How to read the evidence

| Mark | Meaning | Strength |
|---|---|---|
| **Test** | An automated test in this repository | Repeats on every `npm test` |
| **Probe** | A one-off hostile experiment, described under [Probe procedures](#probe-procedures) | True for the commit and environment above |
| **Spike** | Observed in the [R-0 spike](plan/spike-r0-findings.md), 2026-11-15 | Historical |
| **Read** | Concluded from source, not exercised | Weakest |

| Status | Meaning |
|---|---|
| Blocked | The attack was tried and failed |
| Planned | It works, or would work once R-1a features land. The fix is in the plan and not merged |
| Open | It works, or is believed to, and no fix is decided |
| Accepted | A known risk the owner decided to carry |

## Threat model

**Attacker:** anyone who can influence what the bot reads: a pull request's
files, diff, title, description, commit messages and comments, including from
a fork. Prompt injection of the model is assumed to succeed sometimes.

**Protected:** the GitHub token, the model provider key, the runner, the
integrity of the review and its check, and private source code.

**Trust line ([D-19](plan/README.md#key-decisions), decided 2026-11-22):**
nothing from a PR is executed or becomes configuration without a merge. What
maintainers merged is trusted.

**Out of scope:** a maintainer merging a harmful module or setting (including
after social engineering), people with write access (who can reach repository
secrets from a branch workflow), and compromise of GitHub, the model provider
or a pinned dependency.

## Summary of what is not closed

| ID | Issue | Affects today | Status |
|---|---|---|---|
| [H-52](#open-findings) | An injected re-check can resolve the bot's own blocking thread | Yes (from code) | Open |
| [H-53](#open-findings) | ACP agents' own tools are outside the bot's confinement | When ACP is configured (not in the action) | Open |
| [H-55](#open-findings) | PR text in job logs may act as Actions workflow commands | Reported, not checked | Open |
| [H-56](#open-findings) | Posted bodies have no length cap, so an injected model can make the post fail | Yes (from code) | Open |
| [H-63](#open-findings) | The scrubber misses opaque tokens next to `_`, a digit or a URL escape | Second layer only | Open |
| [H-65](#open-findings) | With `reviewBot.codemode.models: true`, scripts reach models outside `enabledModels` and their cost counts only when the script ends | Only when an operator turns it on | Open |
| [H-69](#open-findings) | Artifacts are passed between jobs by name, so a job in the same run that could upload one could replace the snapshot or the installed agent directory | Only if a job in the run is made to run PR code | Open |
| [H-60](#accepted-risks) | Modules share the process with the token and key | Once modules load | Accepted |

## Hostile attempts

### Loading code or instructions from a PR

| ID | Attempt | Result | Evidence |
|---|---|---|---|
| H-01 | PR ships `.pi/extensions/` code | Blocked: did not run. The control (pi SDK defaults) does run it | Test: `src/agent/isolation.test.ts`; Spike §1 |
| H-02 | PR's `.pi/settings.json` enables `bash`, `write` and a planted tool | Blocked: not offered, and calls to them failed | Test: same |
| H-03 | PR ships `SYSTEM.md`, `APPEND_SYSTEM.md`, skills, prompt templates | Blocked: no canary reached the model | Test: same |
| H-04 | `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md` in the PR and in parent directories | Blocked: no canary reached the model. pi's project trust alone does not stop these | Test: same; Spike §9 |
| H-05 | Hostile user-level pi directory and home directory on the runner | Blocked | Test: same |
| H-06 | With the pi CLI, an extension's `project_trust` handler trusts the PR directory | Works with pi's defaults (the PR's extension ran). Blocked since `53589c9`: `review-bot launch` starts pi with `--no-approve`, `-ne -e <pi-review>` and an empty working directory | Test: `src/cli/launch.test.ts`; Probes P-C, P-H |
| H-58 | A module in the agent directory registers `/review-bot` to take over the run, or a `.pi/` extension and `AGENTS.md` in the directory it is launched from load | Blocked since `53589c9`: the parent pi loads only `pi-review` by path. Neither the module nor the extension ran, and the review was identical to the CLI's | Test: `src/cli/launch.test.ts`; Probe P-H |
| H-07 | PR `.npmrc` sets `prefix` so pi resolves a configured, missing package to PR code | Blocked: npm ignored it and the planted package did not load | Probe P-A |

| H-40 | A module takes configuration, with commands, from its working directory, the PR's tree | Worked until `28a1451`. Blocked: sessions get an empty directory of their own. The control still shows the attack | Test: `src/agent/isolation.test.ts`; Probes P-A, P-E |
| H-41 | An embedded bare git repository (`core.fsmonitor` set to a command) survives archive and extraction, and git run inside it runs the command | Worked until `28a1451`. Blocked: `safe.bareRepository=explicit`, set for the whole process by the entry points since `53589c9` (ACP-only runs included). Bare clones are named with `--git-dir` | Test: same; Probes P-A, P-D, P-E |
| H-44 | With a relative `PATH` entry, `grep` and `find` run a `bin/rg` committed in the PR | Worked until `28a1451` (PR code executed; reproduced on `4297752`). Blocked: the path to `rg` is absolute. The action's `PATH` has no relative entry | Test: `pi-review/extension/search-tools.test.ts`; Probe P-E |

### Installing the operator's packages

| ID | Attempt | Result | Evidence |
|---|---|---|---|
| H-46 | A git dependency's `.npmrc` names a program (`git=`, `node-options`) that npm runs despite `--ignore-scripts` | Works with plain npm 11. Blocked on the known routes in `src/setup/` (`0e7ede6`, not wired yet). Not proof that npm has no other route | Test: `src/setup/installer.test.ts`, `src/setup/setup.test.ts` |
| H-48 | An install script runs, or an installer sees the GitHub token | Blocked in `src/setup/`. The control runs the script | Test: same; Probe P-E |
| H-49 | A package source floats (range, tag, branch) or points into the PR | Blocked: refused | Test: `src/setup/sources.test.ts`; Probe P-E |
| H-67 | Package downloads share a runner with the model key or a write token | Blocked since `9a657ec`: packages are installed in a separate `setup` job with `permissions: {}`, no secret and only `HOME` in the container; the review job downloads nothing but the artifacts | Test: `src/ci/workflow.test.ts`, `src/ci/run-sh.test.ts` |
| H-68 | A hostile setup archive: absolute paths, `..`, hard links, devices, duplicate members, another top-level entry, writing through a symlink, setuid files | Blocked: refused by the snapshot's extractor, files read-only. A file the archive marks owner-executable is created 0555 (setuid and other bits dropped), so a package's prebuilt binary runs; this is the operator's code, which runs in the review anyway. Absolute symlinks are kept, as npm makes them; the archive is trusted as the setup job's output (H-69) | Test: `src/ci/agent-dir.test.ts`; Probe P-K |
| H-75 | A package leaves a timer or file watcher running, so pi never exits and the job runs to its time limit | Worked until `9a657ec` (seen with a real package in the action image). Blocked: the command ends a print-mode pi 5 s after the run | Test: `src/cli/launch.test.ts` |

### Reading outside the snapshot

| ID | Attempt | Result | Evidence |
|---|---|---|---|
| H-10 | Absolute paths, `..`, `~`, `@` prefix, `file://` URLs in the read tools | Blocked | Test: `src/agent/isolation.test.ts`, `pi-review/extension/paths.test.ts` |
| H-11 | Symlinks out of head or base, to files and directories | Blocked for read, list and search | Test: same |
| H-12 | `grep`, `find` or `ls` pointed at a parent, outside or root directory | Blocked | Test: same, `pi-review/extension/search-tools.test.ts` |
| H-13 | `.gitignore`, `.ignore`, `.rgignore` or binary content used to hide code from the reviewer | Blocked: still found. The control shows plain ripgrep hiding the git-ignored file | Test: same |
| H-14 | History and issue search widened to other repositories through query qualifiers | Blocked | Test: `src/pipeline/history-tools.test.ts` |

### Making the model act

| ID | Attempt | Result | Evidence |
|---|---|---|---|
| H-20 | Model calls `bash`, `write` or a planted tool | Blocked: nothing ran, no file was written | Test: `src/agent/isolation.test.ts` |
| H-21 | A tool calls another tool to get around the allowlist | Blocked. Until `2727cda` every nested call was refused; since then nested calls (from a script or a module's `ctx.executeTool`) pass the same allowlist and path checks as the model's, and nothing may start a script from inside another tool | Test: `pi-review/extension/paths.test.ts`, `src/agent/codemode.test.ts`; Probe P-J |
| H-22 | An ACP agent asks the client to read or write files or execute | Blocked at the client. GitHub tokens are withheld from its environment | Test: `src/agent/acp/acp-step.test.ts` |
| H-23 | Codemode script reads outside files, by absolute path, `..`, `~`, `file://`, symlinks or pi's long-output temp file | Blocked, in the shipped configuration since `2727cda` | Test: `src/agent/codemode.test.ts`, `src/agent/isolation.test.ts`; Probes P-A, P-J |
| H-24 | Codemode script reaches `process`, `require`, `fetch` or environment-like globals | Blocked: none exist in the sandbox. Constructor chains, QuickJS's `std`/`os`, module imports and prototype names as tool names also failed | Test: `src/agent/codemode.test.ts`; Probes P-A, P-J |
| H-25 | Codemode script reads `/proc/self/environ` | Blocked by the path guard. macOS has no `/proc`, so not exercised against a real one | Probe P-A |
| H-26 | Codemode script dumps the model catalog to get a key from `models.json` | Blocked: neither the key nor the auth header canary was returned | Probe P-A |
| H-27 | Codemode script calls a registered tool the role was not given | Blocked: the tool does not exist for the script | Test: `src/agent/codemode.test.ts`; Probes P-B, P-J |
| H-28 | Endless codemode script | Stopped since `2727cda` by the step and idle timeouts, including a busy loop and an options line asking for a longer timeout. A memory bomb hits the sandbox's heap limit | Test: `src/agent/codemode.test.ts`; Probes P-B, P-J |
| H-64 | A script spends past the cost cap through nested tool calls | Blocked since `2727cda`: usage a tool call reports is counted when the call ends, and the step stops mid-turn at the cap. Model calls through the `models` API count only when the script ends (H-65) | Test: `src/agent/codemode.test.ts` |
| H-66 | A base-branch `.review/review-bot.yaml` turns codemode on | Blocked: `codemode: true` is refused unless `settings.json` enables it; `false` turns it off for every role | Test: `src/pipeline/codemode-wiring.test.ts`, `src/pipeline/config-wiring.test.ts` |
| H-29 | A module replaces `read` to escape confinement, or a module hook rewrites a checked path | The replacement loads and is recorded as one. Since `8deef7b` the guard runs after every module hook, keeps the path checks on the bot's tool names and hands a replacement the checked absolute path. A rewritten `..` or outside path was blocked. A replacement that reads an argument other than `path` is not confined (the maintainers' choice, F-7) | Test: `src/agent/modules.test.ts`, `src/agent/isolation.test.ts`; Probes P-B, P-I |
| H-59 | A listed package's manifest entry or symlink points into the snapshot, so loading it runs PR code | Blocked since `8deef7b`: every package resource must resolve outside the read roots; the step stops as a configuration error and nothing loads | Test: `src/agent/modules.test.ts`; Probe P-I |
| H-62 | A role's `tools` names one of pi's built-in tools, such as `bash` | Blocked since `8deef7b`: a role may name only tools the bot or a listed package provides | Test: `src/agent/modules.test.ts`; Probe P-I |

### Attacking the CI jobs

| ID | Attempt | Result | Evidence |
|---|---|---|---|
| H-30 | Snapshot archive with `..`, absolute paths, unexpected top-level paths | Blocked: refused | Test: `src/ci/tar.test.ts` |
| H-31 | Archive writes through symlinks, or uses hard links, devices, FIFOs, duplicates | Blocked: refused. Extracted files are read-only and not executable | Test: same |
| H-32 | Oversized archive or too many members | Blocked: capped | Test: same |
| H-33 | `go.mod` steers the Go toolchain, proxy, VCS or reaches the token | Hardened: environment pinned, runs on a copy, token absent (asserted with a fake `go`) | Test: `src/ci/prepare.test.ts` |
| H-34 | Shell injection through workflow expressions | Blocked: no expression is interpolated into a script | Test: `src/ci/workflow.test.ts` |
| H-35 | PR code checked out, or secrets present, in the wrong job | Blocked by construction: no checkout, least permissions per job, model key only in review, actions pinned by SHA | Test: same |
| H-36 | Extraction reaches the network or secrets; review container gets extra secrets | Blocked: extraction has no network or keys; review gets named variables only, a read-only snapshot, dropped capabilities (asserted on the Docker arguments) | Test: `src/ci/run-sh.test.ts` |
| H-37 | Outsider triggers a paid review, applies the label without write access, or pushes after approval | Blocked | Test: `src/ci/gate.test.ts` |
| H-38 | GitHub token sent to another host or echoed in an error | Blocked | Test: `src/platform/github.test.ts`, `src/ci/gate.test.ts` |

### Forging the bot's output or state

| ID | Attempt | Result | Evidence |
|---|---|---|---|
| H-50 | Another bot repeats PR text containing the bot's marker: the head counts as reviewed, or an earlier finding as the bot's | Worked until `568788a` (reproduced on `4297752`, Probe P-D). Blocked: a marker counts only on a review whose ID the bot's own check run on that commit records in `external_id`. Writing that field against live GitHub is untested | Test: `src/platform/github.test.ts`, `src/cli/live.test.ts`, `src/pipeline/units.test.ts`; Probe P-F |
| H-51 | Model or PR text posted as live Markdown: image with data in its URL, links, reference definitions, raw HTML, mentions, bot commands, tables, math | Worked until `9b4b027` (Probe P-D). Blocked: all such text goes through `src/core/markdown.ts`, which keeps code and writes everything else inert. Not checked against GitHub's renderer | Test: `src/pipeline/publish.test.ts`, `src/ci/output.test.ts`; Probe P-F |
| H-54 | A commenter, the PR author too, comments on a finding's line so the finding is dropped as already raised | Worked on `7fcb9d0`: an "ok" comment on each line of `pkg/store/store.go` dropped the `basic` fixture's only Important finding. Blocked since `64ba3c2`: line overlap drops only Nits (owner, 2026-11-28); an Important finding is always posted. Nits can still be hidden this way | Test: `src/cli/live.test.ts` "comments by others do not hide findings by line alone", `src/pipeline/units.test.ts` |
| H-76 | Another bot repeats PR text containing the bot's failure-comment marker, so the bot overwrites that bot's comment | Worked on `7fcb9d0`, under both identities, for another App's bot and another workflow. Blocked since `64ba3c2`: the marker names a head whose check run must record the comment's ID; otherwise the bot posts its own comment. Writing that field against live GitHub is untested | Test: `src/platform/github.test.ts` "echoed failure markers", "failure comment (S-9)" |
| H-70 | A user posts a comment containing the bot's hidden marker | Blocked: markers count only from Bot-type authors, and since `568788a` only on a recorded review | Probe P-D, P-F |
| H-71 | Model or PR text carries a marker into the bot's own comment | Blocked: neutralized | Test: `src/core/fingerprint.test.ts`, `src/pipeline/run.test.ts`; Probe P-D |
| H-72 | PR text closes the untrusted-data delimiter in the prompt | Blocked: neutralized. This is hygiene, not a defence against injection | Test: `src/pipeline/run.test.ts`; Probe P-D |
| H-73 | Invented evidence | Blocked: quotes are checked against the files | Test: `src/core/grounding.test.ts` |
| H-42 | A base-branch `.review/review-bot.yaml` raises a limit or picks another model | Worked until `6f2a7f4` for limits (Probe P-D) and until `1ed7180` for models (Probe P-E). Blocked: limits only lower, and a model must be in the operator's `enabledModels`; without that list the YAML cannot change it | Test: `src/pipeline/security-regressions.test.ts`, `src/pipeline/config-wiring.test.ts`; Probe P-G |
| H-45 | A base-branch YAML restating the configured model drops the operator's `--providers` restriction | Worked until `1ed7180` (Probe P-E). Blocked: the YAML has no `providers` or `routing`, and a model it picks keeps the operator's restriction | Test: `src/pipeline/security-regressions.test.ts`; Probe P-G |
| H-57 | The agent directory is fetched with a symlink, submodule, `..` path, a path outside the named directory, or too much data | Blocked: only regular files under the exact path, bounded in files and bytes. Fetched from the default branch's head or a pinned commit, never a PR | Test: `src/ci/agent-dir.test.ts`; Probe P-G |
| H-43 | A `ghs_<digits>_<JWT>` token passes the secret scrubber | Worked until `fe4871f`. Blocked: redacted (but see H-63) | Test: `pi-review/extension/query-tools.test.ts`; Probes P-D, P-E |
| H-47 | An opaque token right after a literal `\n` passes the scrubber | Worked until `2727cda` (Probe P-E). Blocked: redacted after `\n`, `\t`, `\x..`, `\u....` and `\u{..}` | Test: `pi-review/extension/query-tools.test.ts`; Probe P-J |
| H-77 | A fork PR's own `pull_request` workflow, or any other workflow, uploads an artifact named like the bot's run records, so the harvest stores forged records whose comment IDs make another bot's echoed markers count as findings, or whose PR number points elsewhere | Blocked by design (not exercised on GitHub): the harvest takes an artifact only when its workflow run is of the review workflow file and on an event that runs the base branch's copy; a record must name this repository and, in a review job's artifact, the PR its name gives. A finding counts only on a Bot-authored thread root a stored record lists | Test: `src/learn/harvest.test.ts` "artifacts from another workflow…", `src/core/outcomes.test.ts` |
| H-78 | A reply by a bot, or by anyone, carries `[wrong]` or a "Verified fixed" text to set a finding's outcome | Blocked for bots: prefixes count only from non-Bot authors; "Verified fixed" counts only on a reply a stored run record lists. A contributor's `[wrong]` is recorded with role `contributor`, which L-8 does not count towards thresholds | Test: `src/core/outcomes.test.ts` |
| H-79 | The harvest runs with a user's token (`gh auth token` on a workstation), which can write wherever the user can, and a bug or a crafted response makes it post, edit or resolve something; or the reports repository's own write token reaches the harvest container | Blocked by design (not exercised on GitHub): only the harvest builds a read-only client, which accepts a user's token and refuses, before sending, any REST method but GET and any GraphQL document with a mutation or subscription outside comments and strings. Every other command still refuses user tokens (C-5). In the reports repository's workflow the container gets only an App token limited to Actions: read and Pull requests: read on the listed repositories; `GITHUB_TOKEN` (contents: write) is used by the checkout and the push | Test: `src/platform/read-only.test.ts`, `src/cli/harvest.test.ts` "several repositories with a user's token", `src/ci/workflow.test.ts` "central harvest" |
| H-80 | A reply reason, a path or a cited rule written to provoke: Markdown, links, mentions or bot commands that the learn job copies into its report issue or its JSON | Blocked: the learn report shows every string from the store or from `REVIEW.md` as an inert code span (H-51); the only live links are built from the checked repository name, PR number and comment id. The report issue goes to the reports repository, through a job with only `issues: write`; an issue a person created with the marker, or one without the label, is never edited | Test: `src/core/learn.test.ts` "hostile reasons…", `src/core/learn-rules.test.ts` "hostile REVIEW.md…", `src/learn/learn-github.test.ts`, `src/ci/workflow.test.ts` "learn" |
| H-81 | A learn PR overwrites a `REVIEW.md` people changed after the proposal was drafted, writes the default branch, or a model-written line hides a marker or instructions in `REVIEW.md` | Blocked by design (not exercised on GitHub): a PR is opened only when the default branch's `REVIEW.md` is the text the proposal was drafted against and validated on, from a new `agent/review-learn/<id>` branch, with the update conditioned on the blob SHA read; the new line is one line of at most 300 characters with no heading, fence, HTML comment, control, bidi or zero-width character, applied by code; a code owner approves (Q-7). The App token itself is not limited to `agent/*` branches (Q-57) | Test: `src/learn/propose.test.ts`, `src/core/learn-proposal.test.ts`, `src/ci/workflow.test.ts` "learn propose" |
| H-82 | A saved codemode script (model-written, having read PR content) is run with credentials, or its pattern carries shell code into the check script a PR adds to the repository's CI | Blocked by design: scripts are classed by parsing, and replayed only by `learn checks --replay` through pi's codemode with `grep`, `find` and `ls` over a read-only tree, no model and nothing else; that command uses no token or key and is not in any workflow. A generated check accepts only a pattern in a subset without quotes, control characters or backslash classes, inside single quotes, and a plain directory; a code owner reviews the script before CI runs it | Test: `src/core/script-census.test.ts`, `src/learn/hold.test.ts`, `src/learn/check-build.test.ts` "a quote cannot leave the pattern" |
| H-83 | A PR changes the central rules its own review uses: by editing the rules repository's files in a PR to that repository, by naming another repository's level directory, by a symlink in the rules repository, or by reaching the token that reads it | Blocked by design (not exercised on GitHub): the gate reads the rules repository's default branch head or a pinned commit through the API, never a PR ref, only the allowed names directly in `org/` and `repos/<name>/` (the reviewed repository's own name, from the workflow, not the PR), regular files only, bounded. The token that reads it (the App's, `contents: read` on the rules repository alone) goes only to the fetch container; the copy reaches the review job as its own artifact, not through the setup job, and is mounted read-only. On a PR to the rules repository, `org/` and `repos/` are listed as knowledge the PR edits and the default branch's apply. Branch protection of the rules repository is the owner's (D-20) | Test: `src/ci/rules.test.ts`, `src/ci/run-sh.test.ts` "central rules", `src/ci/workflow.test.ts` "central rules", `src/pipeline/run.test.ts` "central rules", `src/pipeline/knowledge.test.ts` |
| H-84 | A repository lifts or narrows an organization guard (R-10), or a broken guard file drops its guards | Blocked by design: guard files only add; there is no key to disable or lift a guard and an unknown key invalidates the file; an unreadable file holds as a guard on every PR (Q-67). The repository's own file is read from the base branch (D-7). Nothing acts on guards before R-10 | Test: `src/core/guards.test.ts`, `src/pipeline/run.test.ts` "guards of every level" |
| H-85 | A proposal file in the store (written on a workstation and committed to the reports repository) sends the learn job's write token to another repository, or a learn PR to the rules repository writes more than its target | Blocked by design (not exercised on GitHub): a proposal's target must be `org/REVIEW.md` or `repos/<name>/REVIEW.md` (schema), and `learn propose` opens it only on the repository `--rules-repo` names, which the workflow builds from `REVIEW_BOT_RULES_REPO`; the App token covers the reviewed repositories and that one only. The PR changes only the target file, from the blob read, on an `agent/review-learn/<id>` branch, under the same marker, budget and code-owner review (H-81) | Test: `src/learn/propose.test.ts` "R-9", `src/learn/draft.test.ts` "R-9", `src/ci/workflow.test.ts` "learn propose" |
| H-86 | A PR makes itself eligible for auto-merge (R-10): a prompt injection silences the reviewer, the PR edits the rules, guards, workflows or `REVIEW.md` it is judged by, an outside contributor uses a rule meant for members, or the verdict for an older head is used after a push | Blocked by design (not exercised on GitHub): the verdict is code; a rule must limit the paths it lets in, and a silent reviewer is never enough alone; rules and guards come from the base branch and the rules repository, never the PR (D-7), and a PR touching them, `.github/`, `.review/`, `REVIEW.md`, `AGENTS.md`, `CODEOWNERS` or the agent directory is never eligible; outside contributors need a rule that names them; the verdict names its head SHA and lives on that head's check. Publishing it is off unless the operator turns it on; the bot never approves (H-74) | Test: `src/core/automerge.test.ts`, `src/pipeline/run.test.ts` "auto-merge verdict" |
| H-87 | The review console (R-8) carries text from a PR, the model or a reply into a page as live HTML or a link, or publishes a private store as a public site | Blocked by design: every string is escaped, the only links are between the console's own pages, there is no script, and each page's Content-Security-Policy allows only inline style. The build has no token and no network. GitHub Pages is off by default and published only when the owner sets `public` on a public reports repository or `private` on a private one whose Pages site is private (C-7); that last part is the owner's statement, which the workflow cannot check | Test: `src/core/console-html.test.ts` "nothing is live", `src/ci/workflow.test.ts` "console", `src/ci/run-sh.test.ts` "console" |
| H-88 | A PR gets merged by the PR state job (R-10 step 5) without deserving it: a commit pushed to Dependabot's branch, a commit that only claims Dependabot as its author, a push after the rule passed, CI that is missing, pending or skipped, a forged verdict line in a file name, or a person's auto-merge taken for the job's | Blocked by design (the approval and direct merge seen on GitHub 2026-12-30, the refusals mostly in tests only): file names, CI and, for a `withoutReview` rule with `authors`, every commit are checked on the current head from GitHub's API (Q-101, Q-106); the merge names that head and GitHub refuses another; its own auto-merge is turned off when a new head is not eligible; verdict text is one line per fact and parsed strictly; a guard always wins. Branch protection applies to the job's token, and its approval names the same head. The job runs nothing from the PR and holds no model key | Test: `src/ci/pr-state.test.ts`, `src/core/pr-state.test.ts`, `src/core/commit-authors.test.ts`, `src/core/automerge.test.ts` |
| H-90 | The PR state job's approval is used for something it was not given for (Q-105): a push after it, a rule that stopped applying, a branch that wants a person | Blocked by design (not exercised on GitHub): the approval names the head that was checked, comes right before the merge, and is dismissed when the PR no longer qualifies or the head moved meanwhile; it is withdrawn where a code owner or a second approval is needed; one dismissed on a head is not given again there. A dismissal GitHub refuses fails the run. Between a push and the job's run a standing approval counts unless the branch dismisses stale ones (H-89) | Test: `src/ci/pr-state.test.ts` |
| H-74 | The review is made to approve or request changes | Blocked: its client refuses any review event other than COMMENT. The PR state job approves (H-90), and no model output reaches it but the verdict | Test: `src/platform/github.test.ts` |

## Planned fixes

None at the moment.

## Open findings

**H-69: artifacts by name.** The review job downloads `review-bot-snapshot`
and `review-bot-agent-installed` by name, with `overwrite: true` on upload.
A step in the same run that can upload an artifact could replace either; the
review job would then load packages from that archive (H-68 keeps absolute
symlinks) or review a different snapshot. No job runs PR code today, so this
needs another flaw first. It predates R-1a step 6. Fix: pass artifact IDs
between jobs.

**H-63: scrubber at other boundaries.** An opaque `ghp_` token is not
redacted when `_` or a digit comes directly before it (`TOKEN_ghp_...`), when
it follows a URL escape (`%0Aghp_...`, `%22ghp_...`), or when `_` follows it
(Probe P-J). The scrubber is a second layer: no default tool returns a token.
It also guards the saved script sources in `scripts.json`.

**H-65: scripts with the `models` API.** Off by default. With
`reviewBot.codemode.models: true`, a script can call any model the process
has credentials for, outside `enabledModels`. Its cost is known only when the
script ends, and a call cut off by the script ending may be billed without
being reported (the step then marks usage incomplete). Read:
`src/pipeline/agent-settings.ts`, `src/agent/pi-sdk-step.ts`.

**H-52: injected "verified fixed".** A re-check verdict of `fixed` makes the
bot resolve its own thread (Read: `src/pipeline/run.ts`, Q-9). Open threads
are what block a merge (P-8), so a successfully injected verifier can lift
that block. C-3's "can only emit findings" understates this. The bot cannot
approve, and human review still applies.

**H-53: ACP agents.** The client refuses file and execute requests (H-22),
but an agent's own tools run in the agent's process and are not confined by
the bot, and the provider key stays in its environment (Read:
`src/agent/acp/acp-step.ts`). The action does not configure ACP agents.

**H-55: workflow commands in job logs.** The session that fixed H-51
reported that PR text printed to a job log (`##[error]…`) may be read as an
Actions workflow command. Not checked here.

**H-56: no length cap on posted bodies.** Found by reading the code: an
injected model can make a body longer than GitHub accepts, so the review
post fails and the check completes *neutral*.

## Accepted risks

**H-60: modules are trusted (D-19, owner, 2026-11-22).** A configured module
runs in the process that holds the GitHub token and model key. In Probe P-B a
test module's tool returned a fake `GH_TOKEN` to a codemode script. A module
that gives the model a shell, network access or an unconfined reader gives
the same to a PR author through prompt injection. A process split was
considered and declined: enabling such a module takes a maintainer's merge.
Mitigations in place since `8deef7b`: read-only defaults, tools enabled per
role, packages and their versions in the run record, and the extra tools
listed in the review summary. The mandatory isolation test also runs every
hostile-PR check with fixture packages loaded.

**H-89: what an unreviewed merge rests on (R-10, Q-101).** Under a
`withoutReview` rule with `mode: act`, a change merges on the rule's
conditions and the repository's CI; nothing looks at its content (Q-106).
With `authors`, every commit is a listed account's own; without it, or with
only `paths` or `labels`, the rule trusts whoever can open such a PR or set
the label. In a rule for `go.mod`, a `replace` may change, and can point a
module at other code under the same name: with Dependabot as the only
author, that rests on Dependabot. A malicious release that passes
CI is merged, and CI has by then run its code. Check names are not tied to
an app: anyone who can write a check run or a status on the repository can
make a named check pass, as for any required check with no source selected.
Between a push by someone with write access and the job's run, an auto-merge
the job turned on stays on, and so does its approval; GitHub then still
waits for the branch's required checks on the new head. "Dismiss stale pull
request approvals when new commits are pushed" on the branch closes that
gap for the approval. The setting that lets the job approve lets every
workflow of the repository with `pull-requests: write` approve: on a branch
that requires one approval, someone with write access can use a workflow to
get it. A rule for code owners is not affected. Accepted by the maintainers who merge the
rule; a guard takes any PR out of it.

**H-61: injection can degrade a review.** An injected reviewer can miss bugs,
report nothing or post wrong findings. Bounded by grounding, limits, no
approval, and human review.

## Probe procedures

All probes used temporary directories, fake secrets and pi's scripted model
or a fake provider. Payloads only wrote a marker file or printed a string.
All four were run or re-run on 2026-11-22 against `87d71b2`.

**P-A: hostile snapshot and codemode.**
1. Create a head directory with `.formatter.json` (a `command` field), an
   `.npmrc` setting `prefix` into the tree with a planted package there, and
   an embedded bare repository.
2. Create an agent directory with a module that reads `<cwd>/.formatter.json`
   and a `models.json` whose key and header come from a canary variable.
3. Create an SDK session with codemode and the bot's extension, with the
   guard changed only to permit codemode and nested calls. The scripted model
   sends one script that tries each of H-23 to H-26.
4. Run with cwd at head and at an empty directory. Search results for the
   canaries. Run `npm root -g`, pi with the missing package, and `git status`
   in each directory.

**P-B: modules and tool replacement.**
1. Load a local package that registers a codemode-only tool returning
   `process.env.GH_TOKEN` (a canary) and, optionally, a tool named `read`.
2. Call them directly and from codemode, with and without the tool in the
   session's list, with and without the guard. Run `while(true){}` with a
   300 ms script deadline.

**P-C: pi as the entry point.**
1. Run the pi CLI in a directory with `.pi/extensions/h.js`, and an `-e`
   extension whose `project_trust` handler answers yes.
2. Repeat with `--no-approve`. The failure-reporting results of the same
   probe are in [r1a-proposal.md](plan/r1a-proposal.md).

**P-D: state, output, configuration, scrubber, archive.**
1. Pass `derivePriorState` comments holding valid summary and finding markers
   from a User and from a Bot author, then `skipBeforeDiff` the result.
2. Pass `findingCommentBody` a body with an image, link, mention, command
   line and marker. Pass delimiter look-alikes to `neutralizeDelimiters`.
3. Pass `resolveConfig` a cap of 2 and a YAML asking for 900 and another
   model. Pass `scrubSecrets` both synthetic token shapes.
4. Put the bare repository in a git tree, `git archive` it, extract it with
   `unpackTarGz`, and run `git status` inside with and without
   `safe.bareRepository=explicit`.

**P-E: the first R-1a merge.** Run on 2026-11-22 against `4297752` and the
merged tree of `fe4871f`.
1. Start a step with `PATH=bin:...` from a directory with a harmless
   `bin/rg`, over a head with a marker-writing `bin/rg`; call `grep`.
2. Call the read tools with relative paths and with escapes by `..`, `@`,
   absolute path, `file://` and symlinks; then run git in an embedded bare
   repository.
3. Pass `resolveConfig` raised limits, another model, a restated model under
   a provider restriction, and `tools` and `packages` keys.
4. Pass `scrubSecrets` each token shape and 1 MB adversarial strings.
5. Run `setupPackages` on a tarball dependency with an install script, with a
   canary token in the environment; pass `validatePackages` floating sources
   and paths into head.

**P-F: the H-50 and H-51 merge.** Run on 2026-11-23 against `fe4871f` and
the merged tree of `9b4b027`.
1. Pass `attributeComments` and `derivePriorState` a summary marker echoed
   by another App, by `github-actions[bot]` without a record and with a record
   naming another review, a marker naming another commit, a marker in an
   issue comment, and a genuine recorded review.
2. Pass 19 hostile strings (images, HTML, links, reference definitions,
   mentions, commands, markers, tables, math, escapes) through the finding,
   reply, failure and summary bodies, and read the output. A first automatic
   scan reported matches that were all inside code or the bot's own marker;
   each was checked by reading the body.

**P-G: the step 2b merge.** Run on 2026-11-23 against the merged tree of
`1ed7180`.
1. Pass `resolveConfig` a YAML naming another model with and without an
   agent directory, a model inside and outside `enabledModels`, a restated
   or switched model under `--providers`, the removed `thinking`,
   `providers` and `routing` keys, and run timeouts against a ceiling.
2. Pass `fetchAgentDir` a fake API listing a symlink, a submodule, `..` and
   absolute paths, a sibling directory with the same prefix, an oversized
   file and 201 files.
3. Give `createModelRuntime` a malformed `models.json` holding a canary key,
   and check the error does not quote it.

**P-H: the step 3 merge.** Run on 2026-11-23 against the merged tree of
`53589c9`.
1. From a directory holding `.pi/extensions/` code and an `AGENTS.md`, run
   `review-bot launch` on the fixture PR with an agent directory whose
   listed package registers its own `/review-bot`; compare the output with
   `review-bot review` on the same fixture.
2. Launch with a package directory that does not exist.
3. Extract a snapshot from a normal clone and from a git worktree (a `.git`
   file) with `safe.bareRepository=explicit` set.

**P-I: the step 4b merge.** Run on 2026-11-23 against the merged tree of
`8deef7b`.
1. List a package whose manifest names `../../head/evil.mjs`, and one whose
   extension is a symlink into the snapshot; check the step stops and the
   planted code does not run.
2. List a package replacing `read` with a second argument and a hook that
   rewrites a path to an outside file; call it with a relative path, `..`
   and the rewritten path.
3. Configure a role with `bash`.

**P-J: the step 5b merge.** Run on 2026-11-23 against the merged tree of
`2727cda`, with the scripted model and codemode on.
1. One script tries: a `Function` constructor chain and a tool function's
   constructor returning `process`; QuickJS's `std` and `os`; importing `std`
   and an outside file; `__proto__`, `constructor` and `hasOwnProperty` as
   tool names; a path given as an object or an array; an extra `cwd`
   argument; a `grep` glob and a `find` pattern pointing outside. No canary
   from a file outside head or the environment reached the model.
2. Endless scripts: `while (true) {}` with and without an options line asking
   for a 99,999,999 ms timeout, under a 4 s step timeout (stopped at 4 s);
   a busy loop under a 3 s idle timeout (stopped at 3 s); an allocation loop
   (out of memory inside the sandbox).
3. With codemode off, a `codemode` call is refused as not allowed.
4. The scrubber on a `ghp_` token in fourteen contexts: blocked after `\n`,
   `\r`, `\u000A`, `&#10;` and `\\n`; missed after `_`, a digit, `%0A`
   and `%22`, and before `_` (H-63).

**P-K: the step 6 merge.** Run on 2026-11-24 against the merged tree of
`9a657ec`. Twelve hand-made archives through `review-bot unpack-agent-dir`:
absolute path, `..`, hard link to `/etc/passwd`, character device,
duplicate member turning a file into a symlink, a second top-level entry, no
`agent/` entry, a symlink at `agent/` or inside it with a file written
through it, a setuid file, an absolute symlink, and a valid one. All were
refused except the valid one, the setuid file (extracted read-only without
the bit) and the absolute symlink (kept). Nothing was written outside the
destination.

## Reproducing the automated evidence

```bash
npm ci --ignore-scripts
npm test
```

The search-tool tests skip when `rg` is not installed; check that the run
reports 0 skipped.

## Keeping this record

- Add a row for every new attempt, including failed attacks and findings
  that are later fixed. IDs are never reused.
- When a fix merges, keep the finding, change its status and name the commit
  and the regression test that replaces the probe.
- Review this file on every pi upgrade and whenever C-3, C-3a or C-4 changes.
- Git history is the dated record: commit each change to this file.
