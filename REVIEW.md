# Review guidance — review-bot

## What failure looks like here

The bot posts something it should not (a secret, text that renders as a link
or mention, a finding on code the PR did not change), writes to GitHub with a
token that should only read, lets a PR's own files change how it is reviewed,
or reports numbers that are wrong (cost shown as 0 when unknown, counts that
double on a re-run).

## Focus on

1. Data from a PR, a model or an artifact reaching Markdown, a shell, a path or a URL without being made inert or validated.
2. Writes that should be idempotent but are not; results that depend on the clock or iteration order where the plan says they must not.
3. Plan rules cited in comments (P-, D-, A-, S-, C-, O-, E-, L-, H- IDs) that the code does not actually follow.
4. `core` importing pi or GitHub code; non-erasable TypeScript syntax; relative imports without `.ts`.

## Don't flag

- Wording of docs and plan files, unless it contradicts the code.
- Test style, as long as the test checks what its name says.

## Needs a human (a marker, not a finding)

Changes to workflow permissions, tokens or the action image. List them on one line at the end of the summary.

## Skip these paths

- `package-lock.json`
- `**/fixtures/**`

## Limits

- At most 5 Nits per review.
