/**
 * Public surface of `eval` (A-2): the replay harness and its inputs (E-4).
 * Scoring, the mechanical diff and the report are pure and live in `core`
 * (src/core/eval.ts). Loads pi through the pipeline: import it lazily from
 * commands that do not run a review.
 */
export { CapturingPlatform, isBotComment } from "./capturing-platform.ts";
export { CorpusError, fixtureDir, type LoadedCorpus, readCorpus, selectCases } from "./corpus.ts";
export { type CaseSource, EVAL_TRIGGER, ReplayError, type ReplayOptions, type ReplayResult, replayCorpus } from "./replay.ts";
export { parseVariants, readVariants, type Variant, VARIANT_NAME_RE, VariantsError } from "./variants.ts";
