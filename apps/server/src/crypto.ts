import { timingSafeEqual } from "node:crypto";

// Small helpers around the platform's own cryptography (WebCrypto and
// Bun.CryptoHasher). This module only picks algorithms and encodings; it
// implements no cryptography.

/** `bytes` random bytes as base64url, without padding. */
export function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString(
    "base64url",
  );
}

/** SHA-256 as hex. Used to store high-entropy secrets: session IDs, tokens, codes. */
export function sha256(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

/** Compares two strings in constant time for equal lengths. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Encrypts secrets at rest with AES-256-GCM from WebCrypto. The key comes
 * from a file on the control plane, never from Postgres. Each value is bound
 * to a context string, such as `anthropic:<userId>`, so a ciphertext copied
 * to another row does not decrypt.
 */
export class SecretBox {
  private constructor(private readonly key: CryptoKey) {}

  /** `raw` is 32 bytes, or their base64 form, as in the key file. */
  static async fromKey(raw: Uint8Array | string): Promise<SecretBox> {
    const bytes =
      typeof raw === "string" ? Buffer.from(raw.trim(), "base64") : raw;
    if (bytes.length !== 32) {
      throw new Error("the credential key must be 32 bytes");
    }
    const key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(bytes),
      "AES-GCM",
      false,
      ["encrypt", "decrypt"],
    );
    return new SecretBox(key);
  }

  static async fromFile(path: string): Promise<SecretBox> {
    return SecretBox.fromKey(await Bun.file(path).text());
  }

  /** Makes the contents of a new key file. */
  static newKeyFile(): string {
    return `${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64")}\n`;
  }

  async seal(plaintext: string, context: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: new TextEncoder().encode(context),
      },
      this.key,
      new TextEncoder().encode(plaintext),
    );
    return `v1.${Buffer.from(iv).toString("base64url")}.${Buffer.from(sealed).toString("base64url")}`;
  }

  async open(sealed: string, context: string): Promise<string> {
    const [version, iv, body] = sealed.split(".");
    if (version !== "v1" || !iv || !body) {
      throw new Error("unknown sealed value format");
    }
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: new Uint8Array(Buffer.from(iv, "base64url")),
        additionalData: new TextEncoder().encode(context),
      },
      this.key,
      new Uint8Array(Buffer.from(body, "base64url")),
    );
    return new TextDecoder().decode(plaintext);
  }
}
