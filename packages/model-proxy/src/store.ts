import type {
  TurnToken,
  TurnTokenClaims,
  Usage,
} from "@holographic-donkey/protocol";

/** A user's Anthropic credential: an API key, or a Claude subscription OAuth token. */
export type AnthropicCredential =
  | { kind: "api-key"; apiKey: string }
  | { kind: "oauth"; accessToken: string };

/** What the control plane stores for one turn token. */
export interface TurnTokenRecord {
  claims: TurnTokenClaims;
  /** True once the turn has ended. The proxy rejects a revoked token. */
  revoked: boolean;
}

/** The usage of one model call, billed to the turn's sender. */
export interface CallUsage {
  turnId: string;
  threadId: string;
  senderUserId: string;
  /** The model that answered, or null if the response did not say. */
  model: string | null;
  usage: Usage;
  at: string;
}

/** Anthropic refused the sender's credential, or the sender has none. */
export interface CredentialRejection {
  turnId: string;
  threadId: string;
  senderUserId: string;
  /** The upstream HTTP status, or null when the sender has no credential. */
  status: number | null;
  /** A reason for the turn's `failed` outcome. It never holds a credential. */
  reason: string;
}

/** The storage the model proxy uses. The control plane implements it. */
export interface ModelProxyStore {
  /** Looks up a turn token. Returns undefined for a token it never minted. */
  findTurnToken(token: TurnToken): Promise<TurnTokenRecord | undefined>;
  /** The sender's Anthropic credential, or undefined if they have none. */
  getCredential(userId: string): Promise<AnthropicCredential | undefined>;
  /** Records one model call's usage, against its turn and its sender. */
  recordUsage(call: CallUsage): Promise<void>;
}

/** A store in memory, for tests. */
export class MemoryModelProxyStore implements ModelProxyStore {
  readonly tokens = new Map<string, TurnTokenRecord>();
  readonly credentials = new Map<string, AnthropicCredential>();
  /** Every recorded call, oldest first. */
  readonly calls: CallUsage[] = [];

  async findTurnToken(token: TurnToken) {
    return this.tokens.get(token);
  }

  async getCredential(userId: string) {
    return this.credentials.get(userId);
  }

  async recordUsage(call: CallUsage) {
    this.calls.push(call);
  }

  addToken(token: TurnToken, claims: TurnTokenClaims): void {
    this.tokens.set(token, { claims, revoked: false });
  }

  revoke(token: TurnToken): void {
    const record = this.tokens.get(token);
    if (record) record.revoked = true;
  }

  /** The sum of every recorded call's usage, for each turn ID or each user ID. */
  totals(by: "turnId" | "senderUserId"): Map<string, Usage> {
    const totals = new Map<string, Usage>();
    for (const call of this.calls) {
      const key = call[by];
      totals.set(key, addUsage(totals.get(key), call.usage));
    }
    return totals;
  }
}

/** The usage fields the proxy reads and adds up. */
export const USAGE_FIELDS = [
  "input_tokens",
  "output_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
] as const;

/** Adds two usages field by field. A missing field counts as 0. */
export function addUsage(a: Usage | undefined, b: Usage): Usage {
  const sum: Usage = { input_tokens: 0, output_tokens: 0 };
  for (const field of USAGE_FIELDS) {
    sum[field] = (a?.[field] ?? 0) + (b[field] ?? 0);
  }
  return sum;
}
