/**
 * Guards for one run (R-9 for R-10): the rules repository's `org/` and
 * `repos/<name>/guards.yaml` and the repository's own `.review/guards.yaml`
 * from the base branch, parsed here and merged by core/guards.ts so that a
 * guard at any level holds. The review records which guards match; nothing
 * acts on them until R-10.
 */
import { parse as parseYaml } from "yaml";
import { type GuardInput, type GuardLevel, type GuardSet, mergeAutoMergeRules, mergeGuards, type RuleSet } from "../core/index.ts";
import type { Knowledge, KnowledgeFile } from "./knowledge.ts";

function input(f: KnowledgeFile, level: GuardLevel): GuardInput & { level: GuardLevel } {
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

/** Auto-merge rules for one run (R-10): every level's `automerge.yaml`, parsed here, merged by core/automerge.ts. */
export function loadAutoMergeRules(k: Knowledge): RuleSet {
  const inputs = [];
  for (const f of k.rules?.automerge ?? []) inputs.push(input(f, f.level === "org" ? "org" : "repo"));
  if (k.automerge !== undefined) inputs.push(input(k.automerge, "repository"));
  return mergeAutoMergeRules(inputs);
}

/** Whether any auto-merge rule file was read: then every run records a verdict (R-10 step 2). */
export function hasAutoMergeRules(k: Knowledge): boolean {
  return k.automerge !== undefined || (k.rules?.automerge.length ?? 0) > 0;
}
