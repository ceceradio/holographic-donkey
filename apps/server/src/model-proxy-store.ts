import type { TurnTokenClaims, Usage } from "@holographic-donkey/protocol";
import { type SecretBox, sha256 } from "./crypto.ts";
import { type Db, one } from "./db.ts";

// The control plane's side of the model proxy (packages/model-proxy, #26):
// the storage it reads turn tokens and credentials from, and writes usage to.
// The shapes follow its `ModelProxyStore` interface.

export type AnthropicCredential =
  | { kind: "api-key"; apiKey: string }
  | { kind: "oauth"; accessToken: string };

export interface TurnTokenRecord {
  claims: TurnTokenClaims;
  revoked: boolean;
}

export interface CallUsage {
  turnId: string;
  threadId: string;
  senderUserId: string;
  model: string | null;
  usage: Usage;
  at: string;
}

export class ModelProxyStore {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly now: () => Date = () => new Date(),
    /** Called after usage is stored, so browsers get the turn's new usage. */
    private readonly onUsage?: (turnId: string) => void,
  ) {}

  /** A token is revoked once its turn ends or it expires. */
  async findTurnToken(token: string): Promise<TurnTokenRecord | undefined> {
    const row = await one(
      this.db,
      `SELECT tt.*, t.status FROM turn_tokens tt JOIN turns t ON t.id = tt.turn_id
       WHERE tt.token_hash = $1`,
      [sha256(token)],
    );
    if (!row) return undefined;
    const expiresAt = new Date(row.expires_at as string);
    return {
      claims: {
        turnId: row.turn_id as string,
        threadId: row.thread_id as string,
        senderUserId: row.sender_user_id as string,
        expiresAt: expiresAt.toISOString(),
      },
      revoked:
        row.revoked_at !== null ||
        row.status !== "running" ||
        expiresAt <= this.now(),
    };
  }

  async getCredential(
    userId: string,
  ): Promise<AnthropicCredential | undefined> {
    const row = await one<{ kind: string; value_sealed: string }>(
      this.db,
      "SELECT kind, value_sealed FROM anthropic_credentials WHERE user_id = $1",
      [userId],
    );
    if (!row) return undefined;
    const value = await this.box.open(row.value_sealed, `anthropic:${userId}`);
    return row.kind === "api-key"
      ? { kind: "api-key", apiKey: value }
      : { kind: "oauth", accessToken: value };
  }

  /** Records one call's usage against its turn and the turn's sender. */
  async recordUsage(call: CallUsage): Promise<void> {
    await this.db.query(
      `INSERT INTO usage (turn_id, user_id, input_tokens, output_tokens,
         cache_creation_input_tokens, cache_read_input_tokens, model, at)
       SELECT id, sender_user_id, $2, $3, $4, $5, $6, $7 FROM turns WHERE id = $1`,
      [
        call.turnId,
        call.usage.input_tokens,
        call.usage.output_tokens,
        call.usage.cache_creation_input_tokens ?? 0,
        call.usage.cache_read_input_tokens ?? 0,
        call.model,
        new Date(call.at),
      ],
    );
    this.onUsage?.(call.turnId);
  }
}
