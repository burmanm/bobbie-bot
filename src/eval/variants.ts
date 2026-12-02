/**
 * Eval variants (R-3 step 5, E-4: "Everything a variant can change is an
 * input"): a JSON file listing the configurations one `review-bot eval`
 * replays side by side, the first being the baseline unless `--baseline`
 * names another. A variant is what the `review` flags would configure:
 *
 * - `models`, `thinking`, `providers`: the role → model map (P-4: no
 *   defaults), as `--model`, `--thinking`, `--providers`;
 * - `agentDir`: the operator's pi agent directory (F-7), as `--agent-dir`;
 * - `acpAgents`: ACP agent definitions, as `--acp-config`'s `agents`;
 * - `methodDir`: a pi-review package directory whose method skill and
 *   prompts are under test (default: this checkout's `pi-review/`);
 * - `knowledge`: per repository, a directory with AGENTS.md / REVIEW.md /
 *   `.review/` (a `REVIEW.md` edit under test) and extra guideline files,
 *   as `--knowledge-dir` / `--guidelines`; other repositories keep their
 *   base tree's knowledge (D-7);
 * - `rules`: central rules (R-9), a rules directory (`org/`, `repos/<name>/`)
 *   for every case and the commit it holds (`ref`, owner/name@sha, unless
 *   the directory has a `rules.json`), as `--rules-dir` / `--rules-ref`. A
 *   copy fetched by the gate is for one repository only; use a clone of the
 *   rules repository for a corpus of several;
 * - `maxCostUsd`, `runTimeout`: the run's limits;
 * - `scripts`: a directory of scripted-model scripts, `<case id>.json` per
 *   case (a missing file: a model that reports nothing). For testing the
 *   harness only; such numbers say nothing about review quality (E-4).
 *
 * Paths are relative to the variants file. The file is operator input, like
 * the flags it stands for.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { AcpAgentConfig, ThinkingLevel } from "../agent/index.ts";
import { THINKING_LEVELS } from "../agent/types.ts";
import { parseAcpUsageConfig } from "../agent/acp/usage.ts";
import { parseRulesRef } from "../core/index.ts";
import { parseDuration, parseModelSpec, PIPELINE_ROLES, type PipelineRole, UNVERIFIED_POLICIES, type UnverifiedPolicy } from "../pipeline/agent-settings.ts";

export const VARIANT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;
const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const MAX_VARIANTS = 10;

const NonEmpty = Type.String({ minLength: 1, maxLength: 4096 });
const roles = <T extends Parameters<typeof Type.Optional>[0]>(t: T) =>
  Type.Object({ reviewer: Type.Optional(t), verifier: Type.Optional(t) }, { additionalProperties: false });

export const AcpAgentSchema = Type.Object(
  {
    command: NonEmpty,
    args: Type.Optional(Type.Array(Type.String())),
    env: Type.Optional(Type.Record(Type.String(), Type.String())),
    model: Type.Optional(NonEmpty),
    /** R-7 step 2: a usage post-processor, as in acp.json. */
    usage: Type.Optional(Type.Union([Type.String(), Type.Object({ from: Type.String(), db: Type.Optional(Type.String()) }, { additionalProperties: false })])),
  },
  { additionalProperties: false },
);

export const VariantSchema = Type.Object(
  {
    name: Type.String({ pattern: VARIANT_NAME_RE.source }),
    description: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    models: Type.Optional(roles(NonEmpty)),
    thinking: Type.Optional(roles(Type.Enum(THINKING_LEVELS))),
    providers: Type.Optional(roles(Type.Array(NonEmpty, { minItems: 1, maxItems: 20 }))),
    agentDir: Type.Optional(NonEmpty),
    acpAgents: Type.Optional(Type.Record(Type.String(), AcpAgentSchema)),
    methodDir: Type.Optional(NonEmpty),
    knowledge: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object({ dir: Type.Optional(NonEmpty), guidelines: Type.Optional(Type.Array(NonEmpty, { maxItems: 50 })) }, { additionalProperties: false }),
      ),
    ),
    rules: Type.Optional(Type.Object({ dir: NonEmpty, ref: Type.Optional(NonEmpty) }, { additionalProperties: false })),
    maxCostUsd: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    runTimeout: Type.Optional(NonEmpty),
    /** Q-8: where an unverified Important finding goes, as `review --unverified`. */
    unverified: Type.Optional(Type.Enum(UNVERIFIED_POLICIES)),
    scripts: Type.Optional(NonEmpty),
  },
  { additionalProperties: false },
);
export type VariantSpec = Static<typeof VariantSchema>;

export const VariantsFileSchema = Type.Object(
  { variants: Type.Array(VariantSchema, { minItems: 1, maxItems: MAX_VARIANTS }) },
  { additionalProperties: false },
);

/** A variant with its paths resolved and its values checked. */
export interface Variant {
  name: string;
  description?: string;
  models: Partial<Record<PipelineRole, string>>;
  thinking: Partial<Record<PipelineRole, ThinkingLevel>>;
  providers: Partial<Record<PipelineRole, string[]>>;
  agentDir?: string;
  acpAgents: Record<string, AcpAgentConfig>;
  methodDir?: string;
  /** Repository → knowledge override. */
  knowledge: Record<string, { dir?: string; guidelines?: string[] }>;
  /** Central rules (R-9) for every case. */
  rules?: { dir: string; ref?: string };
  maxCostUsd?: number;
  runTimeoutMs?: number;
  unverified?: UnverifiedPolicy;
  scripts?: string;
}

export class VariantsError extends Error {
  override name = "VariantsError";
}

/** Parse and check a variants file's text; paths resolve against `baseDir`. Throws a VariantsError. */
export function parseVariants(text: string, baseDir: string): Variant[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new VariantsError(`not JSON: ${(e as Error).message}`);
  }
  if (!Value.Check(VariantsFileSchema, data)) {
    const problems = [...Value.Errors(VariantsFileSchema, data)].slice(0, 10).map((e) => `${e.instancePath || "/"}: ${e.message}`);
    throw new VariantsError(problems.join("; "));
  }
  const problems: string[] = [];
  const names = new Set<string>();
  const path = (p: string) => (isAbsolute(p) ? p : resolve(baseDir, p));
  const variants = data.variants.map((v, i): Variant => {
    const at = `/variants/${i}`;
    if (names.has(v.name.toLowerCase())) problems.push(`${at}/name: duplicate variant ${v.name}`);
    names.add(v.name.toLowerCase());
    for (const role of PIPELINE_ROLES) {
      const spec = v.models?.[role];
      if (spec === undefined) continue;
      try {
        parseModelSpec(spec);
      } catch (e) {
        problems.push(`${at}/models/${role}: ${(e as Error).message}`);
      }
    }
    if (v.models?.reviewer === undefined && v.scripts === undefined && v.agentDir === undefined) {
      problems.push(`${at}: give models.reviewer, an agentDir whose settings name the models, or scripts (P-4: no default model)`);
    }
    for (const name of Object.keys(v.acpAgents ?? {})) if (!AGENT_NAME_RE.test(name)) problems.push(`${at}/acpAgents: invalid agent name ${JSON.stringify(name)}`);
    const acpAgents: Record<string, AcpAgentConfig> = {};
    for (const [name, a] of Object.entries(v.acpAgents ?? {})) {
      const { usage: rawUsage, ...rest } = a;
      const usage = parseAcpUsageConfig(rawUsage);
      if (typeof usage === "string") problems.push(`${at}/acpAgents/${name}/usage: ${usage}`);
      acpAgents[name] = { ...rest, ...(usage === undefined || typeof usage === "string" ? {} : { usage }) };
    }
    for (const repo of Object.keys(v.knowledge ?? {})) if (!REPO_RE.test(repo)) problems.push(`${at}/knowledge: ${JSON.stringify(repo)} is not owner/name`);
    if (v.rules?.ref !== undefined) {
      try {
        parseRulesRef(v.rules.ref);
      } catch (e) {
        problems.push(`${at}/rules/ref: ${(e as Error).message}`);
      }
    }
    let runTimeoutMs: number | undefined;
    if (v.runTimeout !== undefined) {
      runTimeoutMs = parseDuration(v.runTimeout);
      if (runTimeoutMs === undefined) problems.push(`${at}/runTimeout: use for example 90s, 20m or 1.5h`);
    }
    const knowledge: Variant["knowledge"] = {};
    for (const [repo, k] of Object.entries(v.knowledge ?? {})) {
      knowledge[repo] = {
        ...(k.dir === undefined ? {} : { dir: path(k.dir) }),
        ...(k.guidelines === undefined ? {} : { guidelines: k.guidelines.map(path) }),
      };
    }
    return {
      name: v.name,
      ...(v.description === undefined ? {} : { description: v.description }),
      models: { ...v.models },
      thinking: { ...v.thinking },
      providers: { ...v.providers },
      ...(v.agentDir === undefined ? {} : { agentDir: path(v.agentDir) }),
      acpAgents,
      ...(v.methodDir === undefined ? {} : { methodDir: path(v.methodDir) }),
      knowledge,
      ...(v.rules === undefined ? {} : { rules: { dir: path(v.rules.dir), ...(v.rules.ref === undefined ? {} : { ref: v.rules.ref }) } }),
      ...(v.maxCostUsd === undefined ? {} : { maxCostUsd: v.maxCostUsd }),
      ...(runTimeoutMs === undefined ? {} : { runTimeoutMs }),
      ...(v.unverified === undefined ? {} : { unverified: v.unverified }),
      ...(v.scripts === undefined ? {} : { scripts: path(v.scripts) }),
    };
  });
  if (problems.length > 0) throw new VariantsError(problems.join("; "));
  return variants;
}

export function readVariants(file: string): Variant[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    throw new VariantsError(`cannot read ${file}: ${(e as Error).message}`);
  }
  return parseVariants(text, dirname(resolve(file)));
}
