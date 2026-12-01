/**
 * Reading an eval corpus manifest (E-2) from disk: the JSON checked against
 * the schema in src/core/eval-corpus.ts, fixture directories resolved
 * against the manifest's directory and checked to exist, and the cases
 * picked by split and id.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { caseSplits, corpusProblems, type EvalCase, type EvalCorpus, type EvalSplit, isFixtureSource } from "../core/index.ts";

export class CorpusError extends Error {
  override name = "CorpusError";
}

export interface LoadedCorpus {
  corpus: EvalCorpus;
  /** The manifest's directory: fixture paths are relative to it. */
  dir: string;
}

export function readCorpus(file: string): LoadedCorpus {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new CorpusError(`cannot read ${file}: ${(e as Error).message}`);
  }
  const problems = corpusProblems(data);
  if (problems.length > 0) throw new CorpusError(`${file}: ${problems.join("; ")}`);
  const corpus = data as EvalCorpus;
  const dir = dirname(resolve(file));
  for (const c of corpus.cases) {
    if (!isFixtureSource(c.source)) continue;
    const fixture = fixtureDir(dir, c);
    const missing = ["pr.json", "pr.diff", "head", "base"].filter((f) => !existsSync(join(fixture, f)));
    if (!existsSync(fixture) || !statSync(fixture).isDirectory() || missing.length > 0) {
      throw new CorpusError(`${file}: case ${c.id}: fixture ${c.source.fixture} needs ${missing.length > 0 ? missing.join(", ") : "to be a directory"}`);
    }
  }
  return { corpus, dir };
}

export function fixtureDir(corpusDir: string, c: EvalCase): string {
  if (!isFixtureSource(c.source)) throw new Error(`case ${c.id} is not a fixture`);
  return resolve(corpusDir, c.source.fixture);
}

/** The cases to replay, in manifest order: in `split` when given, and among `ids` when given (each must exist). */
export function selectCases(corpus: EvalCorpus, o: { split?: EvalSplit; ids?: readonly string[] }): EvalCase[] {
  const unknown = (o.ids ?? []).filter((id) => !corpus.cases.some((c) => c.id === id));
  if (unknown.length > 0) throw new CorpusError(`no case ${unknown.join(", ")} in corpus ${corpus.name}`);
  const cases = corpus.cases.filter((c) => (o.split === undefined || caseSplits(c).includes(o.split)) && (o.ids === undefined || o.ids.includes(c.id)));
  if (cases.length === 0) throw new CorpusError(`no case of corpus ${corpus.name} is selected`);
  return cases;
}
