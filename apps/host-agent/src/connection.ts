import { readFileSync, statSync } from "node:fs";
import type { Frame, Transport } from "../../../packages/protocol/src/index.ts";
import type { HostAgent } from "./agent.ts";

/** The path on the control plane's HUSK_LISTEN port that host agents connect to. */
export const HOSTS_CONNECT_PATH = "/hosts/connect";

/**
 * Reads the host token that `hd host add` printed. The file must be readable
 * by its owner only. Errors never include the token.
 */
export function readHostToken(path: string): string {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) {
    throw new Error(
      `the host token file ${path} has mode ${mode.toString(8)}; set it to 600`,
    );
  }
  const token = readFileSync(path, "utf8").trim();
  if (!token) throw new Error(`the host token file ${path} is empty`);
  return token;
}

export interface WebSocketOptions {
  /** Sent as `Authorization: Bearer <token>`. */
  token: string;
  /** Allows `ws://`. Only tests set it. */
  allowInsecure?: boolean;
}

/**
 * Wraps a WebSocket to the control plane as a Transport, and resolves once it
 * is open. It refuses a URL that is not `wss://`, so the host token never
 * travels in clear text.
 */
export function openWebSocket(
  url: string,
  options: WebSocketOptions,
): Promise<Transport> {
  const scheme = URL.canParse(url) ? new URL(url).protocol : "";
  if (scheme !== "wss:" && !(options.allowInsecure && scheme === "ws:")) {
    return Promise.reject(
      new Error(
        `the control plane URL must start with wss://, not ${scheme || url}`,
      ),
    );
  }
  return new Promise((resolve, reject) => {
    // Bun's client sends no Origin header, which the control plane requires.
    const socket = new WebSocket(url, {
      headers: { Authorization: `Bearer ${options.token}` },
    } as unknown as string[]);
    socket.binaryType = "arraybuffer";
    let closed = false;
    const transport: Transport = {
      get closed() {
        return closed;
      },
      send(frame: Frame) {
        socket.send(frame);
      },
      close() {
        if (closed) return;
        closed = true;
        socket.close();
        queueMicrotask(() => transport.onClose?.());
      },
    };
    socket.onopen = () => resolve(transport);
    socket.onerror = () => {
      if (socket.readyState !== WebSocket.OPEN) {
        reject(new Error(`cannot connect to ${url}`));
      }
    };
    socket.onmessage = (event) => {
      const data = event.data;
      transport.onFrame?.(
        typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer),
      );
    };
    socket.onclose = () => {
      if (closed) return;
      closed = true;
      transport.onClose?.();
    };
  });
}

export interface ReconnectOptions {
  /** Opens one connection. */
  open: () => Promise<Transport>;
  /** The first wait after a failure. Default 500 ms. */
  minDelayMs?: number;
  /** The longest wait. Default 30 s. */
  maxDelayMs?: number;
  log?: (message: string) => void;
}

/**
 * Keeps the host agent connected: opens a connection, registers, and after a
 * drop waits and tries again, doubling the wait up to `maxDelayMs`. The wait
 * goes back to `minDelayMs` after a connection the control plane accepts.
 * Stops for good when the control plane rejects the host agent, or when the
 * returned `stop` is called.
 */
export function keepConnected(
  agent: HostAgent,
  options: ReconnectOptions,
): { stop: () => void; done: Promise<void> } {
  const min = options.minDelayMs ?? 500;
  const max = options.maxDelayMs ?? 30_000;
  const log = options.log ?? ((message) => console.error(message));
  let stopped = false;
  let current: Transport | undefined;
  let wake: (() => void) | undefined;

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const done = (async () => {
    let delay = min;
    while (!stopped) {
      let transport: Transport;
      try {
        transport = await options.open();
      } catch (error) {
        log(
          `${error instanceof Error ? error.message : error}; retrying in ${delay} ms`,
        );
        await sleep(delay);
        delay = Math.min(delay * 2, max);
        continue;
      }
      if (stopped) {
        transport.close();
        break;
      }
      current = transport;
      const registered = agent.connect(transport);
      // `connect` sets the agent's onClose; run it first, then notice the drop.
      const agentClose = transport.onClose;
      const dropped = new Promise<void>((resolve) => {
        transport.onClose = () => {
          agentClose?.();
          resolve();
        };
        // A socket can close before `connect` set any handler.
        if (transport.closed) resolve();
      });
      const reply = await Promise.race([
        registered,
        dropped.then(() => undefined),
      ]);
      if (reply?.type === "register.rejected") {
        log(`stopping: ${reply.message}`);
        transport.close();
        break;
      }
      if (reply?.type === "register.accepted") delay = min;
      await dropped;
      current = undefined;
      if (stopped) break;
      log(
        `the connection to the control plane dropped; reconnecting in ${delay} ms`,
      );
      await sleep(delay);
      delay = Math.min(delay * 2, max);
    }
  })();

  return {
    stop() {
      stopped = true;
      current?.close();
      wake?.();
    },
    done,
  };
}
