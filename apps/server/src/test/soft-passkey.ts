import { isoCBOR } from "@simplewebauthn/server/helpers";

// A software passkey for tests: it builds the WebAuthn responses a browser
// would send, so the server's checks run against real signatures. It uses
// WebCrypto for keys and signing, and the library's CBOR encoder.

const b64url = (bytes: Uint8Array | ArrayBuffer) =>
  Buffer.from(
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
  ).toString("base64url");

const sha256 = async (data: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(data)));

const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

/** WebCrypto signs ECDSA as r||s; WebAuthn wants DER. */
function toDer(raw: Uint8Array): Uint8Array {
  const int = (part: Uint8Array) => {
    let start = 0;
    while (start < part.length - 1 && part[start] === 0) start++;
    let bytes = part.subarray(start);
    if ((bytes[0] as number) & 0x80) bytes = Uint8Array.of(0, ...bytes);
    return Uint8Array.of(0x02, bytes.length, ...bytes);
  };
  const r = int(raw.subarray(0, 32));
  const s = int(raw.subarray(32));
  return Uint8Array.of(0x30, r.length + s.length, ...r, ...s);
}

export class SoftPasskey {
  private counter = 0;
  readonly id = crypto.getRandomValues(new Uint8Array(16));
  private constructor(
    private readonly keys: CryptoKeyPair,
    private readonly origin: string,
  ) {}

  static async create(origin: string): Promise<SoftPasskey> {
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    return new SoftPasskey(keys, origin);
  }

  private async authData(flags: number, attested?: Uint8Array) {
    const rpIdHash = await sha256(
      new TextEncoder().encode(new URL(this.origin).hostname),
    );
    const count = new Uint8Array(4);
    new DataView(count.buffer).setUint32(0, ++this.counter);
    return Uint8Array.of(...rpIdHash, flags, ...count, ...(attested ?? []));
  }

  private clientData(type: string, challenge: string) {
    return new TextEncoder().encode(
      JSON.stringify({
        type,
        challenge,
        origin: this.origin,
        crossOrigin: false,
      }),
    );
  }

  /** Answers `startRegistration()` options. */
  async register(options: { challenge: string }, verified = true) {
    const jwk = await crypto.subtle.exportKey("jwk", this.keys.publicKey);
    const cose = new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x as string, "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y as string, "base64url"))],
    ]);
    const idLength = Uint8Array.of(0, this.id.length);
    const attested = Uint8Array.of(
      ...new Uint8Array(16),
      ...idLength,
      ...this.id,
      ...isoCBOR.encode(cose),
    );
    const authData = await this.authData(
      UP | AT | (verified ? UV : 0),
      attested,
    );
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]) as never,
    );
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(
          this.clientData("webauthn.create", options.challenge),
        ),
        attestationObject: b64url(attestationObject),
        transports: ["internal"],
      },
    };
  }

  /** Answers `startAuthentication()` options. */
  async authenticate(options: { challenge: string }, verified = true) {
    const authData = await this.authData(UP | (verified ? UV : 0));
    const clientData = this.clientData("webauthn.get", options.challenge);
    const signed = Uint8Array.of(...authData, ...(await sha256(clientData)));
    const raw = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        this.keys.privateKey,
        signed,
      ),
    );
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(toDer(raw)),
      },
    };
  }
}
