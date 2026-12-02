# Running an eval

`review-bot eval` replays a corpus of historical PRs through the real
pipeline, once per **variant** (a configuration: models, method, knowledge),
and reports what each variant would have published: E-3's four numbers and
a mechanical diff against the baseline
([E-4](plan/05-evaluation.md#e-4--replay-harness)). Nothing is posted: the
reviews are captured as files. It is the evidence for the acceptance
procedure ([E-5](plan/05-evaluation.md#e-5--acceptance-procedure)): change
one thing, replay baseline and candidate, attach the report to the PR that
makes the change, and let its reviewer judge the "no longer hit" and "new
findings on known-clean" lists.

The bot does not judge. A *hit* is a finding whose location overlaps an
expected issue; whether it really is that bug is for a person to decide,
and they can write the verdict back into the corpus as a label
([`evals/README.md`](../evals/README.md)).

## Prerequisites

As for a dry run ([running-dry-run.md](running-dry-run.md)): Node 22.19 or
later after `npm ci --ignore-scripts`, `rg` on `PATH`, `gh` logged in with
read access to the corpus's repositories (for PR cases), and the provider
key in the environment (for example `OPENROUTER_API_KEY`). Never put a key
in the corpus, the variants file or the output directory.

## 1. A corpus

A manifest in `evals/` (public repositories) or the reports repository
(private ones). The format is in [`evals/README.md`](../evals/README.md).
Each case is a PR at a given head, or a local fixture, with its expected
issues (known-bad) or none (known-clean).

## 2. Variants

A JSON file with one entry per configuration. The first is the baseline
unless `--baseline` names another; each other variant is diffed against it.
Change one thing per variant (E-5 step 1). Relative paths are relative to
the variants file.

```json
{
  "variants": [
    {
      "name": "baseline",
      "models": { "reviewer": "openrouter/<vendor>/<model>", "verifier": "openrouter/<vendor>/<model>" },
      "maxCostUsd": 3
    },
    {
      "name": "review-md-edit",
      "description": "REVIEW.md: stop flagging generated deep-copy code",
      "models": { "reviewer": "openrouter/<vendor>/<model>", "verifier": "openrouter/<vendor>/<model>" },
      "knowledge": { "k8ssandra/cass-operator": { "dir": "../knowledge/cass-operator" } },
      "maxCostUsd": 3
    }
  ]
}
```

| Field | Same as | Meaning |
|---|---|---|
| `name` | | Letters, digits, `.`, `_`, `-`; names the output directory |
| `description` | | Shown in the report |
| `models` | `--model` | `reviewer`, `verifier`: `<provider>/<id>[:<thinking>]`, or `acp/<agent>`. No defaults (P-4) |
| `thinking` | `--thinking` | Per role |
| `providers` | `--providers` | Per role, OpenRouter only |
| `agentDir` | `--agent-dir` | The operator's pi agent directory: `settings.json` (may name the models), `models.json`, packages (install them first with `review-bot setup`) |
| `acpAgents` | `--acp-config` | `{"<name>": {"command": "…", "args": […], "env": {…}, "model": "…"}}` |
| `methodDir` | | A `pi-review/` directory whose method skill and prompts are under test (default: this checkout's) |
| `knowledge` | `--knowledge-dir`, `--guidelines` | Per repository: `dir` with `AGENTS.md`, `REVIEW.md`, `.review/`, and `guidelines` files. Other repositories keep their base tree's knowledge |
| `rules` | `--rules-dir`, `--rules-ref` | Central rules (R-9) for every case: `{"dir": "…", "ref": "owner/name@<sha>"}`, a clone of the rules repository and the commit it holds (`ref` may be left out when the directory has a `rules.json`, which the gate's copy has, but that copy is for one repository) |
| `maxCostUsd` | `--max-cost` | Per run |
| `runTimeout` | `--run-timeout` | Per run, for example `20m` |
| `unverified` | `--unverified` | `post` (default) or `summary`: where an Important finding the verifier could neither confirm nor refute goes (Q-8) |
| `scripts` | `--script` | A directory of scripted-model scripts, `<case id>.json`. Harness tests only |

A **model change** is two variants that differ only in `models`. A
**method change** is two variants with different `methodDir`s, for example
the `pi-review/` of a `git worktree` of the bot at the old and the new
commit. A **central rule change** is two variants whose `rules` differ, for
example two checkouts of the rules repository. A **`REVIEW.md` change** is a `knowledge` directory with the edited
file; a git ref is not an input, so check the version out into a directory
first.

## 3. Run it

```bash
node src/cli/main.ts eval --corpus evals/<corpus>.json --variants "$TMPDIR/variants.json" --out "$TMPDIR/eval-$(date +%Y%m%d-%H%M)" --split tune
```

- `--runs <n>`: runs per case, default 3. Model output varies, so the
  report shows every run and how many runs hit each expected issue ("2 of
  3"). How many count as "caught" is the reviewer's call (E-5).
- `--split tune|held-out`: `tune` while iterating, `held-out` for the
  decision. Without it, every case runs.
- `--case <id>`: only these cases (repeatable).
- `--baseline <variant>`: the variant the others are compared with.
- `--runs-dir <dir>`: where the run directories (snapshots, stage files)
  go; default `<tmp>/review-bot-runs`. It must have no `.git`, `AGENTS.md`
  or `CLAUDE.md` above it (C-3a), so not inside a checkout.
- `--repo-dir <owner/name>=<dir>`: take a PR case's trees from this local
  clone with `git archive` instead of downloading tarballs through `gh`.
- `--modcache <dir>`: a Go module cache for every run. Off by default, so
  the result does not depend on the machine.
- `--name <name>`: the reviewer name, as for `review`.

Runs go one at a time; a run costs what a dry run of that PR costs. Cases
× variants × runs reviews in all, so start with `--runs 1` and a few
`--case`s to check the setup.

The exit code is 0 when the report is written, whatever it says; 1 when the
corpus, a variant or the replay cannot be used, or the eval was stopped (no
report then); 2 for a usage error.

## 4. Read the report

`--out` (new or empty) then holds:

```
eval.json                         the report, kind "eval" (shared envelope)
eval.md                           the same as Markdown, also printed on stdout
<variant>/<case>/run-<n>.review.json   the captured review, GitHub payload shape
<variant>/<case>/run-<n>.record.json   the run record (A-6)
```

`eval.md` has:

- **Headline**, per variant: known-bad hit (case-runs with an expected
  issue hit), Important hit (expected Important issues hit by an Important
  finding), findings on known-clean (Important findings there, per replay),
  spend and wall time (mean / p95 per run), and failed or skipped runs. A
  run that failed or was skipped hits nothing. `≥` marks spend that is a
  lower bound because a step (an ACP agent, for example) reported no usage.
- **Verifier**, per variant over reviewed runs: findings the verifier
  refuted; expected issues *lost to the verifier* (a refuted finding would
  have hit one that no published finding hit, per run); published
  Important findings it did not confirm; those shown in the summary only
  (`unverified: summary`); and the share of published findings labelled
  `wrong` in the corpus. A variant without a `verifier` model next to one
  with it shows what verification costs and saves.
- **Expected issues**: "k of N" runs per variant for each.
- Per candidate, against the baseline: **no longer hit**, **new findings
  on known-clean** (the two lists E-5 asks the reviewer to judge), newly
  hit, hit in fewer or more runs, gone from known-clean, and every
  published finding that appeared, disappeared or moved, by fingerprint.
- **Findings on known-clean cases** and every **run**, with its status
  and how many findings the verifier refuted in it.

All text from the model, the PRs and the corpus is shown inert, so the
Markdown can be pasted into a PR or an issue (H-51). To judge a finding,
open its `run-<n>.review.json`; to record the verdict, add a label with its
fingerprint (the full value is in `eval.json`) to the case.

## 5. Compare with an independent review

A review written elsewhere, by a person or a stronger model in an
interactive session (L-7), can be put next to a replay and diffed
mechanically. Save it in GitHub's review payload shape (`{"commit_id",
"body", "comments": [{"path", "line", "start_line", "body"}]}`, or the
bot's own dry-run output), with each comment's first word its tag
(`Important`, `Nit`, `Pre-existing`):

```bash
node src/cli/main.ts compare human-review.json eval-out/candidate/case-1
node src/cli/main.ts compare human-review.json bot-dry-run.json --tolerance 2 --format json
```

Against a case directory it reads every `run-<n>.review.json`: for each
imported comment, in how many runs the bot commented on the same lines
(and how often with the same tag), and every place the bot commented on
that the imported review did not. A match is a place, not a verdict. Only
inline comments are compared.

## Limits

- A hit is an overlap, not proof (E-6). Until verdicts are labelled, the
  numbers are an upper bound.
- While the corpus is small, every case is in both splits, and the report
  says so: the numbers are a regression guard, not a quality measure.
- The scripted model (`scripts`) tests the harness only; the report marks
  such variants.
