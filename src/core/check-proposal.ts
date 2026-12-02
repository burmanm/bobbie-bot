/**
 * A check proposal (R-6 steps 4–5; L-5): the generated check with its
 * fixtures and test, the results of running it in-process on them and over
 * the default branch, and the `REVIEW.md` line it replaces. Stored by
 * `learn checks --build` as `learn/checks/<id>.json`; `learn propose` opens
 * its PR. Pure schema and helpers.
 */
import { createHash } from "node:crypto";
import { Type, type Static } from "typebox";
import { ProposalEdit } from "./learn-proposal.ts";
import { RUN_RECORD_TOOL } from "./run-record.ts";
import { Category } from "./schemas.ts";

export const CHECK_PROPOSAL_SCHEMA_VERSION = 1;
const Sha256 = Type.String({ pattern: "^[0-9a-f]{64}$" });
const Hit = Type.Object({ path: Type.String(), line: Type.Integer({ minimum: 1 }), text: Type.String() }, { additionalProperties: false });

export const CheckProposal = Type.Object(
  {
    tool: Type.Literal(RUN_RECORD_TOOL),
    toolVersion: Type.String(),
    repo: Type.String(),
    generatedAt: Type.String(),
    kind: Type.Literal("learn-check"),
    schemaVersion: Type.Literal(CHECK_PROPOSAL_SCHEMA_VERSION),
    name: Type.String(),
    /** Of the cluster and the detector's source: one check per detector of a candidate. */
    id: Type.String({ pattern: "^[0-9a-f]{12}$" }),
    clusterId: Type.String({ pattern: "^[0-9a-f]{12}$" }),
    category: Category,
    rule: Type.Optional(Type.String()),
    pattern: Type.String(),
    prs: Type.Array(Type.Integer({ minimum: 1 })),
    scripts: Type.Array(Type.Object({ runId: Type.String(), scriptId: Type.String() }, { additionalProperties: false })),
    spec: Type.Object(
      { pattern: Type.String(), dir: Type.String(), name: Type.Optional(Type.String()), ignoreCase: Type.Boolean() },
      { additionalProperties: false },
    ),
    /** Repository-relative path → text, as the PR adds them. */
    files: Type.Array(Type.Object({ path: Type.String(), text: Type.String() }, { additionalProperties: false })),
    results: Type.Object(
      {
        mustFlag: Type.Array(Type.Object({ prNumber: Type.Integer({ minimum: 1 }), path: Type.String(), hits: Type.Integer({ minimum: 0 }) }, { additionalProperties: false })),
        mustNotFlag: Type.Array(Type.Object({ prNumber: Type.Integer({ minimum: 1 }), path: Type.String(), hits: Type.Integer({ minimum: 0 }) }, { additionalProperties: false })),
        defaultBranch: Type.Object(
          {
            sha: Type.String(),
            checked: Type.Integer({ minimum: 0 }),
            /** Probable false positives: code nobody flagged (L-5 step 4). At most 50. */
            hits: Type.Array(Hit),
            hitCount: Type.Integer({ minimum: 0 }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    /** The default branch's `REVIEW.md` and the line the check replaces (L-5 step 5). */
    reviewMd: Type.Object(
      {
        sha256: Sha256,
        delete: Type.Optional(ProposalEdit),
        editedSha256: Type.Optional(Sha256),
        /** Why no line is deleted. */
        keep: Type.Optional(Type.String()),
      },
      { additionalProperties: false },
    ),
    status: Type.Union([Type.Literal("ready"), Type.Literal("refused")]),
    detail: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type CheckProposal = Static<typeof CheckProposal>;

export function checkId(clusterId: string, sourceSha256: string): string {
  return createHash("sha256").update(`check\n${clusterId}\n${sourceSha256}`).digest("hex").slice(0, 12);
}
