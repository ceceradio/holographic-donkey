import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { generateSecret, generateURI, verify as verifyTotp } from "otplib";
import { type SecretBox, sha256 } from "../crypto.ts";
import { type Db, one } from "../db.ts";

// Second factors: passkeys (WebAuthn, through @simplewebauthn/server), TOTP
// (through otplib), and single-use recovery codes stored as hashes.

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const RECOVERY_CODE_COUNT = 10;
const ISSUER = "Holographic Donkey";

/** Where a single-use challenge belongs: a session, or a browser before login. */
export type Binding = { sessionId: string } | { anonHash: string };

export class Challenges {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Stores a challenge, replacing any earlier one of the same kind and binding. */
  async put(
    kind: string,
    binding: Binding,
    data: unknown,
    options: { ttlMs?: number; lookup?: string } = {},
  ): Promise<void> {
    const [column, value] = bindingColumn(binding);
    await this.db.query(
      `DELETE FROM auth_challenges WHERE kind = $1 AND ${column} = $2`,
      [kind, value],
    );
    await this.db.query(
      `INSERT INTO auth_challenges (id, kind, ${column}, lookup_hash, data, expires_at)
       VALUES ($1, $2, $3, $4, $5::text::jsonb, $6)`,
      [
        crypto.randomUUID(),
        kind,
        value,
        options.lookup ? sha256(options.lookup) : null,
        JSON.stringify(data),
        new Date(this.now().getTime() + (options.ttlMs ?? CHALLENGE_TTL_MS)),
      ],
    );
  }

  /** Removes and returns a live challenge. Each challenge works one time. */
  async take<T>(
    kind: string,
    binding: Binding,
    lookup?: string,
  ): Promise<T | undefined> {
    const [column, value] = bindingColumn(binding);
    const row = await one<{ data: T; expires_at: Date }>(
      this.db,
      `DELETE FROM auth_challenges WHERE kind = $1 AND ${column} = $2
         AND ($3::text IS NULL OR lookup_hash = $3)
       RETURNING data, expires_at`,
      [kind, value, lookup === undefined ? null : sha256(lookup)],
    );
    if (!row || new Date(row.expires_at) <= this.now()) return undefined;
    return row.data;
  }
}

function bindingColumn(binding: Binding): [string, string] {
  return "sessionId" in binding
    ? ["session_id", binding.sessionId]
    : ["anon_hash", binding.anonHash];
}

export interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface SecondFactorStatus {
  totp: boolean;
  passkeys: Passkey[];
  recoveryCodesLeft: number;
}

export class SecondFactors {
  private readonly rpId: string;

  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly challenges: Challenges,
    private readonly webOrigin: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.rpId = new URL(webOrigin).hostname;
  }

  async status(userId: string): Promise<SecondFactorStatus> {
    const user = await one<{ totp_secret_sealed: string | null }>(
      this.db,
      "SELECT totp_secret_sealed FROM users WHERE id = $1",
      [userId],
    );
    const passkeys = await this.db.query<Record<string, unknown>>(
      "SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = $1 ORDER BY created_at",
      [userId],
    );
    const codes = await one<{ count: number }>(
      this.db,
      "SELECT count(*)::int AS count FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL",
      [userId],
    );
    return {
      totp: Boolean(user?.totp_secret_sealed),
      passkeys: passkeys.map((row) => ({
        id: row.id as string,
        name: row.name as string,
        createdAt: new Date(row.created_at as string).toISOString(),
        lastUsedAt: row.last_used_at
          ? new Date(row.last_used_at as string).toISOString()
          : null,
      })),
      recoveryCodesLeft: Number(codes?.count ?? 0),
    };
  }

  async hasAny(userId: string): Promise<boolean> {
    const status = await this.status(userId);
    return status.totp || status.passkeys.length > 0;
  }

  // TOTP

  async startTotp(
    userId: string,
    username: string,
    sessionId: string,
  ): Promise<{ secret: string; otpauthUrl: string }> {
    const secret = generateSecret();
    await this.challenges.put(
      "totp-setup",
      { sessionId },
      { sealed: await this.box.seal(secret, `totp-setup:${userId}`) },
    );
    return {
      secret,
      otpauthUrl: generateURI({ issuer: ISSUER, label: username, secret }),
    };
  }

  /** Saves the pending TOTP secret if `code` matches it. */
  async confirmTotp(
    userId: string,
    sessionId: string,
    code: string,
  ): Promise<boolean> {
    const pending = await this.challenges.take<{ sealed: string }>(
      "totp-setup",
      { sessionId },
    );
    if (!pending) return false;
    const secret = await this.box.open(pending.sealed, `totp-setup:${userId}`);
    const result = await verifyTotp({
      secret,
      token: code.trim(),
      epochTolerance: 30,
      epoch: Math.floor(this.now().getTime() / 1000),
    });
    if (!result.valid || !("timeStep" in result)) return false;
    await this.db.query(
      "UPDATE users SET totp_secret_sealed = $2, totp_last_step = $3 WHERE id = $1",
      [userId, await this.box.seal(secret, `totp:${userId}`), result.timeStep],
    );
    return true;
  }

  /**
   * Checks a TOTP code. A code from a time step at or before the last one
   * accepted is refused, so each code works one time.
   */
  async verifyTotp(userId: string, code: string): Promise<boolean> {
    const user = await one<{
      totp_secret_sealed: string | null;
      totp_last_step: string | number | null;
    }>(
      this.db,
      "SELECT totp_secret_sealed, totp_last_step FROM users WHERE id = $1",
      [userId],
    );
    if (!user?.totp_secret_sealed) return false;
    const secret = await this.box.open(
      user.totp_secret_sealed,
      `totp:${userId}`,
    );
    const lastStep =
      user.totp_last_step === null ? undefined : Number(user.totp_last_step);
    const result = await verifyTotp({
      secret,
      token: code.trim(),
      epochTolerance: 30,
      epoch: Math.floor(this.now().getTime() / 1000),
      afterTimeStep: lastStep,
    });
    if (!result.valid || !("timeStep" in result)) return false;
    // A second request with the same code may race this one; only one wins.
    const claimed = await this.db.query(
      `UPDATE users SET totp_last_step = $2 WHERE id = $1
         AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id`,
      [userId, result.timeStep],
    );
    return claimed.length === 1;
  }

  async removeTotp(userId: string): Promise<void> {
    await this.db.query(
      "UPDATE users SET totp_secret_sealed = NULL, totp_last_step = NULL WHERE id = $1",
      [userId],
    );
  }

  // Recovery codes

  /** Makes new codes and voids the old ones. Returns the codes to show one time. */
  async newRecoveryCodes(userId: string): Promise<string[]> {
    // 16 characters from a 32-character alphabet: 80 random bits each.
    const alphabet = "abcdefghijkmnpqrstuvwxyz23456789";
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const text = [...bytes].map((byte) => alphabet[byte % 32]).join("");
      return (text.match(/.{4}/g) as string[]).join("-");
    });
    await this.db.transaction(async (tx) => {
      await tx.query("DELETE FROM recovery_codes WHERE user_id = $1", [userId]);
      for (const code of codes) {
        await tx.query(
          "INSERT INTO recovery_codes (id, user_id, code_hash) VALUES ($1, $2, $3)",
          [crypto.randomUUID(), userId, sha256(normalizeRecoveryCode(code))],
        );
      }
    });
    return codes;
  }

  /** Uses a recovery code. Each code works one time. */
  async useRecoveryCode(userId: string, code: string): Promise<boolean> {
    const used = await this.db.query(
      `UPDATE recovery_codes SET used_at = $3
       WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING id`,
      [userId, sha256(normalizeRecoveryCode(code)), this.now()],
    );
    return used.length === 1;
  }

  // Passkeys

  async registrationOptions(
    user: { id: string; username: string; displayName: string },
    sessionId: string,
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = await this.db.query<{
      credential_id: string;
      transports: string[];
    }>("SELECT credential_id, transports FROM passkeys WHERE user_id = $1", [
      user.id,
    ]);
    const options = await generateRegistrationOptions({
      rpName: ISSUER,
      rpID: this.rpId,
      userName: user.username,
      userDisplayName: user.displayName,
      userID: new TextEncoder().encode(user.id),
      attestationType: "none",
      excludeCredentials: existing.map((row) => ({
        id: row.credential_id,
        transports: row.transports,
      })),
      authenticatorSelection: {
        residentKey: "required",
        userVerification: "required",
      },
    });
    await this.challenges.put(
      "passkey-register",
      { sessionId },
      { challenge: options.challenge },
    );
    return options;
  }

  /** Saves a new passkey if the response answers this session's challenge. */
  async register(
    userId: string,
    sessionId: string,
    response: RegistrationResponseJSON,
    name: string,
  ): Promise<Passkey | undefined> {
    const pending = await this.challenges.take<{ challenge: string }>(
      "passkey-register",
      { sessionId },
    );
    if (!pending) return undefined;
    const result = await verifyRegistrationResponse({
      response,
      expectedChallenge: pending.challenge,
      expectedOrigin: this.webOrigin,
      expectedRPID: this.rpId,
      requireUserVerification: true,
    }).catch(() => undefined);
    if (!result?.verified) return undefined;
    const { credential } = result.registrationInfo;
    const id = crypto.randomUUID();
    const createdAt = this.now();
    await this.db.query(
      `INSERT INTO passkeys (id, user_id, credential_id, public_key, counter, transports, name, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7, $8)`,
      [
        id,
        userId,
        credential.id,
        Buffer.from(credential.publicKey).toString("base64url"),
        credential.counter,
        JSON.stringify(credential.transports ?? []),
        name,
        createdAt,
      ],
    );
    return { id, name, createdAt: createdAt.toISOString(), lastUsedAt: null };
  }

  /** Options to sign in with a passkey. With no user, any passkey of this site is asked for. */
  async authenticationOptions(
    binding: Binding,
    userId?: string,
  ): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const allow = userId
      ? await this.db.query<{ credential_id: string; transports: string[] }>(
          "SELECT credential_id, transports FROM passkeys WHERE user_id = $1",
          [userId],
        )
      : [];
    const options = await generateAuthenticationOptions({
      rpID: this.rpId,
      userVerification: "required",
      allowCredentials: allow.map((row) => ({
        id: row.credential_id,
        transports: row.transports,
      })),
    });
    await this.challenges.put("passkey-auth", binding, {
      challenge: options.challenge,
      userId: userId ?? null,
    });
    return options;
  }

  /**
   * Checks a passkey sign-in. Returns the user ID it proves, or undefined.
   * With `userId`, the passkey must belong to that user.
   */
  async authenticate(
    binding: Binding,
    response: AuthenticationResponseJSON,
  ): Promise<string | undefined> {
    const pending = await this.challenges.take<{
      challenge: string;
      userId: string | null;
    }>("passkey-auth", binding);
    if (!pending || typeof response?.id !== "string") return undefined;
    const row = await one<{
      id: string;
      user_id: string;
      public_key: string;
      counter: string | number;
      transports: string[];
    }>(
      this.db,
      "SELECT id, user_id, public_key, counter, transports FROM passkeys WHERE credential_id = $1",
      [response.id],
    );
    if (!row || (pending.userId && row.user_id !== pending.userId)) {
      return undefined;
    }
    const result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: pending.challenge,
      expectedOrigin: this.webOrigin,
      expectedRPID: this.rpId,
      requireUserVerification: true,
      credential: {
        id: response.id,
        publicKey: new Uint8Array(Buffer.from(row.public_key, "base64url")),
        counter: Number(row.counter),
        transports: row.transports,
      },
    }).catch(() => undefined);
    if (!result?.verified || !result.authenticationInfo.userVerified) {
      return undefined;
    }
    await this.db.query(
      "UPDATE passkeys SET counter = $2, last_used_at = $3 WHERE id = $1",
      [row.id, result.authenticationInfo.newCounter, this.now()],
    );
    return row.user_id;
  }

  async removePasskey(userId: string, passkeyId: string): Promise<boolean> {
    const rows = await this.db.query(
      "DELETE FROM passkeys WHERE id = $1 AND user_id = $2 RETURNING id",
      [passkeyId, userId],
    );
    return rows.length === 1;
  }

  /** Removes every second factor, for an admin reset. */
  async resetAll(userId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.query("DELETE FROM passkeys WHERE user_id = $1", [userId]);
      await tx.query("DELETE FROM recovery_codes WHERE user_id = $1", [userId]);
      await tx.query(
        "UPDATE users SET totp_secret_sealed = NULL, totp_last_step = NULL WHERE id = $1",
        [userId],
      );
    });
  }
}

function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9]/g, "");
}
