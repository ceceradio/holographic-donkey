// Passwords follow NIST SP 800-63B: 12 to 128 characters of any Unicode, no
// character class rules, no forced changes, and no common passwords. Hashing
// is Argon2id through Bun.password.

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;

const ARGON2 = {
  algorithm: "argon2id",
  memoryCost: 64 * 1024, // KiB, so 64 MiB
  timeCost: 3,
} as const;

let common: Set<string> | undefined;

async function commonPasswords(): Promise<Set<string>> {
  if (!common) {
    const text = await Bun.file(
      new URL("./common-passwords.txt", import.meta.url),
    ).text();
    common = new Set(
      text.split("\n").filter((line) => line && !line.startsWith("#")),
    );
  }
  return common;
}

/** Returns why a new password is refused, or undefined if it is fine. */
export async function passwordProblem(
  password: string,
): Promise<string | undefined> {
  const length = [...password.normalize("NFC")].length;
  if (length < MIN_PASSWORD_LENGTH) {
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (length > MAX_PASSWORD_LENGTH) {
    return `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  }
  if ((await commonPasswords()).has(password.toLowerCase())) {
    return "This password is too common. Choose another one.";
  }
  return undefined;
}

export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password.normalize("NFC"), ARGON2);
}

let dummyHash: Promise<string> | undefined;

/**
 * Checks a password. With no stored hash (an unknown user), it still runs
 * one Argon2id verification, so the response time does not show whether the
 * account exists.
 */
export async function verifyPassword(
  password: string,
  hash: string | undefined,
): Promise<boolean> {
  if (!hash) {
    dummyHash ??= hashPassword("not a real password, only for timing");
    await Bun.password.verify(password, await dummyHash);
    return false;
  }
  return Bun.password.verify(password.normalize("NFC"), hash);
}
