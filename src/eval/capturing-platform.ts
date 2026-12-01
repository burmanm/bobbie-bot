/**
 * The eval's `Platform` (E-4): reads the historical PR and captures the
 * would-be review instead of posting it. It is the dry-run platform, whose
 * output is already the GitHub review payload shape E-4 asks for, with one
 * difference: the bot's own earlier comments on the PR are hidden, so every
 * replay is a first-round full review of the case, whatever any reviewer
 * posted there live. Otherwise a finding already posted on the real PR would
 * be deduplicated away (S-6) and look like a miss. People's comments as of
 * the case's head stay: they are part of what the reviewer saw then.
 */
import { decodeMarkers } from "../core/index.ts";
import { DryRunPlatform, type PrComment, type PrReader } from "../platform/index.ts";

/** A comment some review-bot reviewer wrote: recorded by a check run, or carrying a marker. */
export function isBotComment(c: PrComment): boolean {
  return c.recordedBy !== undefined || decodeMarkers(c.body).length > 0 || /<!--\s*review-bot:/.test(c.body);
}

export class CapturingPlatform extends DryRunPlatform {
  override readonly kind: string;

  constructor(reader: PrReader) {
    super(reader);
    this.kind = `eval:${reader.kind}`;
  }

  override async listComments(): Promise<PrComment[]> {
    return (await super.listComments()).filter((c) => !isBotComment(c));
  }

  /** The bot's comments are hidden, so there is no earlier review to compare with: always the full diff. */
  override async getDiff(sinceSha?: string): Promise<string | undefined> {
    return sinceSha === undefined ? super.getDiff() : undefined;
  }
}
