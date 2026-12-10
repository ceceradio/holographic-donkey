// Structured logs, one JSON object per line. Callers never pass secrets, and
// as a second line of defense the logger drops fields with secret-like names
// and masks values that look like a token this system issues or stores.

export type LogFields = Record<string, unknown>;

export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

const SECRET_KEY =
  /token|password|secret|cookie|authorization|credential|private_?key|challenge|^(code|state|value|otp|totpCode|recoveryCode)$/i;

const SECRET_VALUE = [
  /hdt_[A-Za-z0-9_-]{20,}/g, // turn tokens
  /hdh_[A-Za-z0-9_-]{20,}/g, // host tokens
  /gh[opsur]_[A-Za-z0-9_]{20,}/g, // GitHub tokens
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-ant-[A-Za-z0-9_-]{10,}/g, // Anthropic keys and OAuth tokens
  /-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g,
];

function scrub(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    let text = value;
    for (const pattern of SECRET_VALUE)
      text = text.replace(pattern, "[redacted]");
    return text;
  }
  if (value instanceof Error) {
    return { name: value.name, message: scrub(value.message, depth + 1) };
  }
  if (Array.isArray(value)) {
    return depth > 4 ? "[...]" : value.map((item) => scrub(item, depth + 1));
  }
  if (value && typeof value === "object") {
    if (depth > 4) return "[...]";
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? "[redacted]" : scrub(item, depth + 1);
    }
    return out;
  }
  return value;
}

/** A logger that writes JSON lines to `sink`. */
export function createLogger(
  sink: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Logger {
  const write = (level: string, message: string, fields: LogFields = {}) => {
    sink(
      JSON.stringify({
        at: new Date().toISOString(),
        level,
        message: scrub(message),
        ...(scrub(fields) as LogFields),
      }),
    );
  };
  return {
    info: (message, fields) => write("info", message, fields),
    warn: (message, fields) => write("warn", message, fields),
    error: (message, fields) => write("error", message, fields),
  };
}
