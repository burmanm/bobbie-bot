/**
 * Finding outcomes (L-2): what happened to each published finding, read from
 * its review thread by plain code (P-1). The harvest job (A-7) supplies the
 * threads and the run records; this module decides.
 *
 * Which threads are the bot's: a thread root counts only when a run record of
 * this PR lists the comment's id in `publishedCommentIds`, the author is a
 * Bot, and its finding marker names a finding that record published. A marker
 * alone proves nothing (H-50); the record is written by the bot's own code.
 *
 * Signals, latest explicit one first:
 *
 * | Signal | Outcome |
 * |---|---|
 * | A person's reply whose first line starts `[wrong]`, `[intentional]`, `[not-worth-it]` | that category; the rest of the line is the reason |
 * | The bot's own "Verified fixed" reply (a reply a run record lists) | `fixed` |
 * | No explicit signal; thread resolved and outdated (the flagged lines changed) | `fixed` |
 * | No explicit signal; thread resolved, lines unchanged | `unlabelled`, with the last reply by a person as the reason |
 * | Thread open | no outcome |
 *
 * A committed GitHub suggestion changes the lines, so it shows as the third
 * row. A prefix written by a bot is ignored: bots echo text. Reactions (👍 /
 * 👎 on the root) are recorded, never counted as an outcome. Logins are not
 * stored (O-4: not per person); the actor's role is.
 */
import { Type, type Static } from "typebox";
import { decodeOwnMarker } from "./marker.ts";
import { RUN_RECORD_TOOL, type RunRecord } from "./run-record.ts";
import { Category, Location, Tag } from "./schemas.ts";

export const OUTCOMES = ["fixed", "wrong", "intentional", "not-worth-it", "unlabelled"] as const;
export type Outcome = (typeof OUTCOMES)[number];

export const OUTCOME_SIGNALS = ["reply-prefix", "bot-verified-fixed", "resolved-after-change", "resolved-unchanged"] as const;
export type OutcomeSignal = (typeof OUTCOME_SIGNALS)[number];

/** L-8: only maintainers' outcomes count towards thresholds; others are recorded. */
export const ACTOR_ROLES = ["maintainer", "contributor", "bot"] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

export const OUTCOMES_SCHEMA_VERSION = 1;
const MAX_REASON = 300;

/** GitHub author associations that make a commenter a maintainer (L-8). */
const MAINTAINER_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export const FindingOutcome = Type.Object(
  {
    fingerprint: Type.String({ minLength: 1 }),
    fingerprintVersion: Type.Integer({ minimum: 1 }),
    /** The run that published the finding. */
    runId: Type.String({ minLength: 1 }),
    /** The thread root. */
    commentId: Type.String({ minLength: 1 }),
    tag: Tag,
    category: Category,
    anchor: Location,
    ruleRefs: Type.Optional(Type.Array(Type.String())),
    mechanizable: Type.Boolean(),
    threadResolved: Type.Boolean(),
    threadOutdated: Type.Boolean(),
    reactions: Type.Object({ up: Type.Integer({ minimum: 0 }), down: Type.Integer({ minimum: 0 }) }),
    /** Absent while the thread is open with no explicit signal. */
    outcome: Type.Optional(Type.Enum(OUTCOMES)),
    signal: Type.Optional(Type.Enum(OUTCOME_SIGNALS)),
    actorRole: Type.Optional(Type.Enum(ACTOR_ROLES)),
    /** The actor is the PR's author. */
    byPrAuthor: Type.Optional(Type.Boolean()),
    /** One line, from the reply. */
    reason: Type.Optional(Type.String({ maxLength: MAX_REASON })),
    /**
     * When the deciding reply was written. For a resolution, which GitHub does
     * not timestamp, the thread's last comment.
     */
    at: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);
export type FindingOutcome = Static<typeof FindingOutcome>;

export const OutcomeCounts = Type.Object({
  published: Type.Integer({ minimum: 0 }),
  fixed: Type.Integer({ minimum: 0 }),
  wrong: Type.Integer({ minimum: 0 }),
  intentional: Type.Integer({ minimum: 0 }),
  notWorthIt: Type.Integer({ minimum: 0 }),
  unlabelled: Type.Integer({ minimum: 0 }),
  open: Type.Integer({ minimum: 0 }),
});
export type OutcomeCounts = Static<typeof OutcomeCounts>;

/** One PR's outcomes, in the shared report envelope (maintenance-agents §6). */
export const PrOutcomes = Type.Object(
  {
    tool: Type.Literal(RUN_RECORD_TOOL),
    toolVersion: Type.String(),
    repo: Type.String(),
    generatedAt: Type.String(),
    kind: Type.Literal("outcomes"),
    schemaVersion: Type.Literal(OUTCOMES_SCHEMA_VERSION),
    prNumber: Type.Integer({ minimum: 1 }),
    metrics: OutcomeCounts,
    findings: Type.Array(FindingOutcome),
  },
  { additionalProperties: false },
);
export type PrOutcomes = Static<typeof PrOutcomes>;

export interface ThreadAuthor {
  login: string;
  /** GitHub user type: "Bot", "User", "Organization". */
  type: string;
}

export interface ThreadComment {
  /** GitHub's numeric id (REST `id`, GraphQL `databaseId`), as a string. */
  id: string;
  author: ThreadAuthor;
  /** GitHub `authorAssociation`: OWNER, MEMBER, COLLABORATOR, CONTRIBUTOR, NONE, ... */
  association: string;
  body: string;
  createdAt: string;
}

/** A review thread as the harvest reads it. */
export interface ReviewThread {
  resolved: boolean;
  /** The flagged lines changed since the comment (GitHub `isOutdated`). */
  outdated: boolean;
  resolvedBy?: ThreadAuthor;
  /** Root first, replies in order. */
  comments: ThreadComment[];
  /** Reactions on the root. */
  reactions?: { up: number; down: number };
  /**
   * The file and lines the root comment is on, at the commit it was written
   * on (GitHub's original lines); no lines for a comment on the whole file.
   * Used for missed findings (O-1).
   */
  location?: { path: string; startLine?: number; endLine?: number };
}

export interface OutcomeInput {
  botId: string;
  prAuthor: string;
  /** This PR's run records. */
  records: readonly RunRecord[];
  threads: readonly ReviewThread[];
}

const PREFIX_RE = /^\s*\[(wrong|intentional|not-worth-it)\]\s*(.*)$/i;
const VERIFIED_FIXED_RE = /^\s*\*\*Verified fixed\b/;

/** One line of untrusted text, without control characters, capped. */
export function oneLine(text: string, max = MAX_REASON): string {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  const clean = first.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

interface Signal {
  outcome: Outcome;
  signal: OutcomeSignal;
  actor: ThreadAuthor;
  association?: string;
  reason?: string;
  at: string;
}

/** The outcome of every finding the bot published on this PR, in thread order. */
export function deriveOutcomes(input: OutcomeInput): FindingOutcome[] {
  const byComment = new Map<string, RunRecord>();
  for (const r of input.records) for (const id of r.run.result.publishedCommentIds) byComment.set(id, r);

  // The association GitHub reported for each login anywhere in the threads,
  // for the role of whoever resolved a thread (resolvedBy has none).
  const associations = new Map<string, string>();
  for (const t of input.threads) for (const c of t.comments) if (!associations.has(c.author.login)) associations.set(c.author.login, c.association);

  const role = (a: ThreadAuthor, association?: string): ActorRole => {
    if (a.type === "Bot") return "bot";
    return MAINTAINER_ASSOCIATIONS.has(association ?? associations.get(a.login) ?? "") ? "maintainer" : "contributor";
  };

  const out: FindingOutcome[] = [];
  const seen = new Set<string>();
  for (const t of input.threads) {
    const root = t.comments[0];
    if (root === undefined || root.author.type !== "Bot" || seen.has(root.id)) continue;
    const record = byComment.get(root.id);
    if (record === undefined) continue;
    const marker = decodeOwnMarker(root.body, "finding", input.botId);
    if (marker === undefined || marker.run !== record.run.runId) continue;
    const finding = record.findings.find((f) => f.status === "published" && f.fingerprint === marker.fingerprint);
    if (finding === undefined) continue;
    seen.add(root.id);

    let explicit: Signal | undefined;
    let lastHuman: ThreadComment | undefined;
    for (const c of t.comments.slice(1)) {
      let s: Signal | undefined;
      if (c.author.type === "Bot") {
        if (byComment.has(c.id) && VERIFIED_FIXED_RE.test(c.body)) s = { outcome: "fixed", signal: "bot-verified-fixed", actor: c.author, at: c.createdAt };
      } else {
        lastHuman = c;
        const first = c.body.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
        const m = PREFIX_RE.exec(first);
        if (m) {
          s = { outcome: m[1]!.toLowerCase() as Outcome, signal: "reply-prefix", actor: c.author, association: c.association, at: c.createdAt };
          const reason = oneLine(m[2]!);
          if (reason !== "") s.reason = reason;
        }
      }
      if (s !== undefined && (explicit === undefined || s.at >= explicit.at)) explicit = s;
    }

    let decided = explicit;
    if (decided === undefined && t.resolved) {
      const last = t.comments[t.comments.length - 1]!;
      const actor = t.resolvedBy ?? { login: "", type: "User" };
      decided = t.outdated
        ? { outcome: "fixed", signal: "resolved-after-change", actor, at: last.createdAt }
        : { outcome: "unlabelled", signal: "resolved-unchanged", actor, at: last.createdAt };
      if (!t.outdated && lastHuman !== undefined) {
        const reason = oneLine(lastHuman.body);
        if (reason !== "") decided.reason = reason;
      }
    }

    const anchor = finding.locations[0]!;
    const o: FindingOutcome = {
      fingerprint: finding.fingerprint,
      fingerprintVersion: finding.fingerprintVersion,
      runId: record.run.runId,
      commentId: root.id,
      tag: finding.tag,
      category: finding.category,
      anchor: { path: anchor.path, startLine: anchor.startLine, endLine: anchor.endLine },
      mechanizable: finding.mechanizable.possible,
      threadResolved: t.resolved,
      threadOutdated: t.outdated,
      reactions: { up: t.reactions?.up ?? 0, down: t.reactions?.down ?? 0 },
    };
    if (finding.ruleRefs !== undefined && finding.ruleRefs.length > 0) o.ruleRefs = [...finding.ruleRefs];
    if (decided !== undefined) {
      o.outcome = decided.outcome;
      o.signal = decided.signal;
      if (decided.actor.login !== "" || decided.actor.type === "Bot") {
        o.actorRole = role(decided.actor, decided.association);
        o.byPrAuthor = decided.actor.type !== "Bot" && decided.actor.login === input.prAuthor;
      }
      if (decided.reason !== undefined) o.reason = decided.reason;
      o.at = decided.at;
    }
    out.push(o);
  }
  return out;
}

export function countOutcomes(findings: readonly FindingOutcome[]): OutcomeCounts {
  const c: OutcomeCounts = { published: findings.length, fixed: 0, wrong: 0, intentional: 0, notWorthIt: 0, unlabelled: 0, open: 0 };
  for (const f of findings) {
    switch (f.outcome) {
      case undefined:
        c.open++;
        break;
      case "not-worth-it":
        c.notWorthIt++;
        break;
      default:
        c[f.outcome]++;
    }
  }
  return c;
}

export function prOutcomes(o: { repo: string; prNumber: number; toolVersion: string; generatedAt: string; findings: FindingOutcome[] }): PrOutcomes {
  return {
    tool: RUN_RECORD_TOOL,
    toolVersion: o.toolVersion,
    repo: o.repo,
    generatedAt: o.generatedAt,
    kind: "outcomes",
    schemaVersion: OUTCOMES_SCHEMA_VERSION,
    prNumber: o.prNumber,
    metrics: countOutcomes(o.findings),
    findings: o.findings,
  };
}
