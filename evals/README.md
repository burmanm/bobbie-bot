# Eval corpora

Corpus manifests and labels for `review-bot eval`
([E-2](../docs/plan/05-evaluation.md#e-2--corpus),
[E-4](../docs/plan/05-evaluation.md#e-4--replay-harness)). Public
repositories' corpora live here; private ones live in the organization's
reports repository. The code under review is not stored here: a case points
at a PR on GitHub at a given head, or at a fixture directory.

How to run one: [docs/running-eval.md](../docs/running-eval.md).

There is no real corpus yet. The first cases are to come from the
cass-operator reconcile audit and the seed dry-run reviews, once an owner
has confirmed each bug's location (E-2). The fixture corpus the tests use is
in [`src/eval/fixtures/corpus/`](../src/eval/fixtures/corpus/): three small
local PRs and two scripted variants. It shows the format, and its numbers
say nothing about review quality.

## Manifest

One JSON file per corpus, checked against the schema in
[`src/core/eval-corpus.ts`](../src/core/eval-corpus.ts). Unknown fields are
errors, so a typo is caught before anything runs. The values below are
illustrative, not a real case.

```json
{
  "schemaVersion": 1,
  "name": "cass-operator",
  "description": "Known-bad and known-clean PRs of k8ssandra/cass-operator.",
  "cases": [
    {
      "id": "reconcile-nil-status",
      "kind": "known-bad",
      "source": {
        "repo": "k8ssandra/cass-operator",
        "number": 1021,
        "baseSha": "<40-hex merge base>",
        "headSha": "<40-hex head at the time>"
      },
      "splits": ["tune", "held-out"],
      "origin": { "kind": "audit", "ref": "RP M5 reconcile audit", "confirmedBy": "<owner>" },
      "expected": [
        {
          "id": "nil-status",
          "path": "pkg/reconciliation/reconcile_racks.go",
          "startLine": 120,
          "endLine": 124,
          "tag": "important",
          "category": "correctness",
          "description": "Status.ObservedGeneration is read before the nil check."
        }
      ],
      "labels": []
    },
    {
      "id": "docs-only-1033",
      "kind": "known-clean",
      "source": { "repo": "k8ssandra/cass-operator", "number": 1033, "baseSha": "…", "headSha": "…" },
      "origin": { "kind": "clean" }
    }
  ]
}
```

### Cases

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Lower case letters, digits, `.`, `_`, `-`; unique. Names the output directory |
| `kind` | yes | `known-bad` (at least one expected issue) or `known-clean` (none) |
| `source` | yes | A PR, or `{ "fixture": "<dir>" }` relative to the manifest |
| `splits` | no | `tune`, `held-out` or both (the default). Reports say how many cases are in both |
| `expected` | known-bad | The issues the bot should find |
| `labels` | no | Verdicts written back after judging (below) |
| `origin` | no | `kind`: `follow-up`, `incident`, `human-review`, `audit`, `bot-fixed`, `seed`, `clean` or `fixture`; `ref`; `confirmedBy` |
| `note` | no | Free text |

A **PR source** is `repo`, `number`, `baseSha`, `headSha` and optionally
`asOf`. The replay reviews the PR as it was at `headSha` (like
`review --head`): the base is the merge base of the head with the PR's base,
and comments made after the head's commit time (or `asOf`) are left out.
If that merge base is not `baseSha`, the run fails before any model call,
because the case would not be the snapshot the manifest describes. For bugs
found by human review, `headSha` is the head *at the time the comment was
made* (E-2).

A **fixture source** is a directory in the `review --fixture` layout:
`pr.json` (`repo`, `number`, title, body, SHAs, …), `pr.diff`, `head/`,
`base/`, and optionally `comments.json`.

The case's knowledge (`AGENTS.md`, `REVIEW.md`, `.review/`) is read from its
base tree. A `REVIEW.md` edit under test goes in a variant (see the how-to).

### Expected issues

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | Unique within the case |
| `path` | yes | Head-side path, relative, `/`-separated |
| `startLine`, `endLine` | `startLine` | Head-side lines; `endLine` defaults to `startLine`. Give the whole range the bug spans: there is no tolerance |
| `tag` | yes | `important`, `nit` or `pre-existing`: what the bot should call it. "Important hit" needs an Important finding |
| `category` | no | As A-3's categories |
| `description` | yes | One or two sentences: what must be found |

A published finding **hits** an expected issue when any of its locations is
on the same path with overlapping lines. That is a candidate match, not a
verdict (E-6).

### Labels

After someone has judged a replay's findings (outside the bot, E-0), they
can write their verdicts back, so the next mechanical report is more
accurate (E-3). A label is keyed by the finding's fingerprint, which the
eval report lists (the JSON has the full 64 hex characters) and which stays
the same across runs and variants for the same issue at the same code
(A-4).

```json
"labels": [
  { "fingerprint": "<64 hex>", "verdict": "matches", "expected": "nil-status", "by": "<owner>" },
  { "fingerprint": "<64 hex>", "verdict": "not-a-match", "expected": "nil-status", "note": "Same lines, other bug." },
  { "fingerprint": "<64 hex>", "verdict": "wrong" },
  { "fingerprint": "<64 hex>", "verdict": "correct", "note": "A real bug on a clean PR." }
]
```

- `matches`: the finding is the expected issue, wherever it is anchored.
- `not-a-match`: it overlaps the issue but is not it.
- `wrong`: the finding is wrong; it hits nothing.
- `correct`: the finding is right. On a known-clean case it is then not
  counted as a false alarm (consider whether the case is still clean).
