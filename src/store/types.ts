/**
 * The `Store` interface (A-2, A-7): durable run records, outcomes and, from
 * R-3 step 3, per-PR metrics records, written only by the harvest job; from
 * R-5, the learn job's proposals, written only by the learn job. Never
 * written by the review job (D-13). Implementations: a directory that is the working
 * tree of a reports repository (default), object storage later.
 *
 * One store holds one reviewer's data (`ai-review/<name>`, C-2): a second
 * reviewer (R-7) has its own, so outcomes keyed by PR never mix.
 *
 * Every write is idempotent: storing what is already there changes nothing,
 * so a harvest can be repeated and a reports repository gets no empty commits.
 */
import { Type, type Static } from "typebox";
import type { CheckProposal, LearnProposal, PrMetrics, PrOutcomes, RunRecord, SavedScripts } from "../core/index.ts";

export const HARVEST_STATE_SCHEMA_VERSION = 1;

/** Where the harvest job left off (O-2), per repository and reviewer. */
export const HarvestState = Type.Object(
  {
    schemaVersion: Type.Literal(HARVEST_STATE_SCHEMA_VERSION),
    /** `created_at` of the newest artifact harvested; the next harvest lists from here (inclusive). */
    artifactsSince: Type.Optional(Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$" })),
    /** PRs that were open when last read; their outcomes are read again. */
    openPrs: Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 10_000 }),
    /**
     * R-10 (Q-77): ended PRs an auto-merge rule would have merged, read again
     * until `until` so a later revert is seen.
     */
    watchPrs: Type.Optional(
      Type.Array(Type.Object({ number: Type.Integer({ minimum: 1 }), until: Type.String() }, { additionalProperties: false }), { maxItems: 10_000 }),
    ),
  },
  { additionalProperties: false },
);
export type HarvestState = Static<typeof HarvestState>;

export interface PutResult {
  /** Where it was stored, for logs. */
  path: string;
  /** False when the store already held the same content. */
  changed: boolean;
}

export interface Store {
  readonly kind: string;
  /** A run record, with its saved scripts when codemode ran (A-6). Content-addressed: re-runs of one GitHub run do not collide. */
  putRunRecord(record: RunRecord, scripts?: SavedScripts): Promise<PutResult>;
  /** Run records of a repository, or of one PR, oldest first. */
  listRunRecords(repo: string, prNumber?: number): Promise<RunRecord[]>;
  /** The same, each with the saved scripts stored next to it (A-6), when there are any (R-6). */
  listRunsWithScripts(repo: string, prNumber?: number): Promise<Array<{ record: RunRecord; scripts?: SavedScripts }>>;
  /** Replaces the PR's outcomes; unchanged findings and counts write nothing, whatever `generatedAt` says. */
  putOutcomes(outcomes: PrOutcomes): Promise<PutResult>;
  getOutcomes(repo: string, prNumber: number): Promise<PrOutcomes | undefined>;
  /** PR numbers with outcomes stored. */
  listOutcomePrs(repo: string): Promise<number[]>;
  /** Replaces the PR's metrics record (O-1); unchanged content writes nothing, whatever `generatedAt` says. */
  putPrMetrics(metrics: PrMetrics): Promise<PutResult>;
  getPrMetrics(repo: string, prNumber: number): Promise<PrMetrics | undefined>;
  /** PR numbers with a metrics record stored. */
  listPrMetricsPrs(repo: string): Promise<number[]>;
  /** Repositories (`owner/name`) with any of this reviewer's data, sorted. */
  listRepos(): Promise<string[]>;
  getHarvestState(repo: string): Promise<HarvestState | undefined>;
  putHarvestState(repo: string, state: HarvestState): Promise<PutResult>;
  /** The learn job's proposals (R-5, L-4), one per cluster id; written by the learn job, not the harvest. */
  putProposal(proposal: LearnProposal): Promise<PutResult>;
  getProposal(repo: string, id: string): Promise<LearnProposal | undefined>;
  /** By id. */
  listProposals(repo: string): Promise<LearnProposal[]>;
  /** Check proposals (R-6, L-5), one per id; written by the learn job. */
  putCheckProposal(proposal: CheckProposal): Promise<PutResult>;
  /** By id. */
  listCheckProposals(repo: string): Promise<CheckProposal[]>;
}

export class StoreError extends Error {
  override name = "StoreError";
}
