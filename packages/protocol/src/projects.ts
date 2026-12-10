import { z } from "zod";

/** An ID the control plane assigns: users, threads, turns, husks, hosts, jobs. */
export const IdSchema = z.string().min(1).max(128);

/** An ISO 8601 timestamp with a timezone, such as `2026-12-10T02:15:54.498Z`. */
export const TimestampSchema = z.iso.datetime({ offset: true });

/** A GitHub repository as `owner/name`. */
export const RepoSchema = z
  .string()
  .regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/, "expected owner/name");

/** The resources one husk VM gets. */
export const HuskSizeSchema = z.strictObject({
  cpus: z.int().min(1),
  memoryMiB: z.int().min(256),
  diskGiB: z.int().min(1),
});
export type HuskSize = z.infer<typeof HuskSizeSchema>;

/**
 * Who GitHub actions in a project's husks run as: the thread's creator, or
 * the GitHub App's bot account.
 */
export const GithubIdentityKindSchema = z.enum(["creator", "bot"]);
export type GithubIdentityKind = z.infer<typeof GithubIdentityKindSchema>;

/** One repo a user connected, with the settings its husks use. */
export const ProjectSchema = z.strictObject({
  id: IdSchema,
  repo: RepoSchema,
  baseBranch: z.string().min(1),
  huskSize: HuskSizeSchema,
  githubIdentity: GithubIdentityKindSchema,
});
export type Project = z.infer<typeof ProjectSchema>;

/**
 * A turn token: an opaque random string. The control plane looks it up to
 * find its claims; husks and Claude Code never read anything from it.
 */
export const TurnTokenSchema = z
  .string()
  .regex(/^hdt_[A-Za-z0-9_-]{43}$/, "expected a turn token");
export type TurnToken = z.infer<typeof TurnTokenSchema>;

/** Makes a new turn token from 32 random bytes. */
export function generateTurnToken(): TurnToken {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const base64 = btoa(String.fromCharCode(...bytes));
  return `hdt_${base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

/**
 * What the control plane stores for a turn token. The model proxy bills every
 * call made with the token to `senderUserId`, and rejects the token after
 * `expiresAt` or once the turn ends, whichever comes first.
 */
export const TurnTokenClaimsSchema = z.strictObject({
  turnId: IdSchema,
  threadId: IdSchema,
  senderUserId: IdSchema,
  expiresAt: TimestampSchema,
});
export type TurnTokenClaims = z.infer<typeof TurnTokenClaimsSchema>;

/** What `apiKeyHelper` gets back: the current turn's token. */
export const TurnTokenResponseSchema = z.strictObject({
  token: TurnTokenSchema,
  expiresAt: TimestampSchema,
});
export type TurnTokenResponse = z.infer<typeof TurnTokenResponseSchema>;

/** What the git credential helper in a husk asks for. */
export const GithubTokenRequestSchema = z.strictObject({
  repo: RepoSchema,
  permission: z.enum(["read", "write"]),
});
export type GithubTokenRequest = z.infer<typeof GithubTokenRequestSchema>;

/** A short-lived GitHub token, and the account its actions show up as. */
export const GithubTokenResponseSchema = z.strictObject({
  token: z.string().min(1),
  expiresAt: TimestampSchema,
  identity: z.strictObject({
    kind: GithubIdentityKindSchema,
    login: z.string().min(1),
  }),
});
export type GithubTokenResponse = z.infer<typeof GithubTokenResponseSchema>;
