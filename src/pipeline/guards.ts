/**
 * Guards for one run (R-9 for R-10): the rules repository's `org/` and
 * `repos/<name>/guards.yaml` and the repository's own `.review/guards.yaml`
 * from the base branch, parsed here and merged by core/guards.ts so that a
 * guard at any level holds. The review records which guards match; nothing
 * acts on them until R-10.
 */
import { parse as parseYaml } from "yaml";
import { type GuardInput, type GuardLevel, type GuardSet, mergeGuards } from "../core/index.ts";
import type { Knowledge, KnowledgeFile } from "./knowledge.ts";

function input(f: KnowledgeFile, level: GuardLevel): GuardInput {
  try {
    // A YAML alias bomb is not expanded: the files are small and the schema is flat.
    return { level, source: f.path, value: parseYaml(f.text, { maxAliasCount: 0 }) as unknown };
  } catch (e) {
    return { level, source: f.path, value: undefined, parseError: `not valid YAML: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}` };
  }
}

export function loadGuards(k: Knowledge): GuardSet {
  const inputs: GuardInput[] = [];
  for (const f of k.rules?.guards ?? []) inputs.push(input(f, f.level === "org" ? "org" : "repo"));
  if (k.guards !== undefined) inputs.push(input(k.guards, "repository"));
  return mergeGuards(inputs);
}
