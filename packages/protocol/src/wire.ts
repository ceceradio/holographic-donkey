import {
  type ControlPlaneMessage,
  ControlPlaneMessageSchema,
  type HostMessage,
  HostMessageSchema,
  STREAM_INITIAL_WINDOW,
  type StreamClose,
  type StreamCredit,
} from "./host-protocol.ts";

// The host connection carries two kinds of WebSocket frame: JSON text frames
// for control messages, and binary frames for stream data. A binary frame is
// the channel ID as a 4-byte unsigned big-endian integer, then the payload.

export const STREAM_FRAME_HEADER_BYTES = 4;

/** One WebSocket frame: text for a control message, binary for stream data. */
export type Frame = string | Uint8Array;

export class ProtocolError extends Error {
  override name = "ProtocolError";
}

export function encodeControl(
  message: HostMessage | ControlPlaneMessage,
): string {
  return JSON.stringify(message);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProtocolError("control frame is not JSON");
  }
}

/** Parses and validates a text frame from a host agent. */
export function decodeHostMessage(text: string): HostMessage {
  const result = HostMessageSchema.safeParse(parseJson(text));
  if (!result.success) {
    throw new ProtocolError(`invalid host message: ${result.error.message}`);
  }
  return result.data;
}

/** Parses and validates a text frame from the control plane. */
export function decodeControlPlaneMessage(text: string): ControlPlaneMessage {
  const result = ControlPlaneMessageSchema.safeParse(parseJson(text));
  if (!result.success) {
    throw new ProtocolError(
      `invalid control plane message: ${result.error.message}`,
    );
  }
  return result.data;
}

export function encodeStreamFrame(
  channelId: number,
  payload: Uint8Array,
): Uint8Array {
  const frame = new Uint8Array(STREAM_FRAME_HEADER_BYTES + payload.length);
  new DataView(frame.buffer).setUint32(0, channelId);
  frame.set(payload, STREAM_FRAME_HEADER_BYTES);
  return frame;
}

export function decodeStreamFrame(frame: Uint8Array): {
  channelId: number;
  payload: Uint8Array;
} {
  if (frame.length < STREAM_FRAME_HEADER_BYTES) {
    throw new ProtocolError("stream frame is shorter than its header");
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.length);
  const channelId = view.getUint32(0);
  if (channelId === 0) throw new ProtocolError("stream frame has channel 0");
  return { channelId, payload: frame.subarray(STREAM_FRAME_HEADER_BYTES) };
}

/** One end of a connection, such as a WebSocket. */
export interface Transport {
  send(frame: Frame): void;
  close(): void;
  readonly closed: boolean;
  onFrame?: (frame: Frame) => void;
  onClose?: () => void;
}

/**
 * Two connected in-memory transports for tests. Frames arrive asynchronously
 * and in order. `close()` on either end drops the connection: frames still in
 * flight are lost, and both ends get `onClose`.
 */
export function createTransportPair(): [Transport, Transport] {
  const make = (): Transport & { peer?: Transport } => ({
    closed: false,
    send(frame) {
      if (this.closed) throw new ProtocolError("transport is closed");
      const peer = this.peer;
      queueMicrotask(() => {
        if (!peer || peer.closed) return;
        peer.onFrame?.(frame);
      });
    },
    close() {
      for (const end of [a, b]) {
        if (end.closed) continue;
        (end as { closed: boolean }).closed = true;
        queueMicrotask(() => end.onClose?.());
      }
    },
  });
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

/**
 * One end of a stream channel, with credit-based backpressure. `write`
 * queues data and sends only as much as the peer has granted. Received data
 * is granted back to the peer once `onData` returns, unless `manualCredit` is
 * set, in which case the owner calls `credit` when it has consumed the data.
 */
export class StreamChannel {
  private sendWindow = STREAM_INITIAL_WINDOW;
  private receiveWindow = STREAM_INITIAL_WINDOW;
  private queue: Uint8Array[] = [];
  closed = false;
  onData?: (data: Uint8Array) => void;
  onClose?: (reason?: string) => void;
  /** Called when every written byte has been sent. */
  onDrain?: () => void;

  constructor(
    readonly channelId: number,
    private readonly sendFrame: (frame: Frame) => void,
    private readonly sendControl: (message: StreamCredit | StreamClose) => void,
    readonly manualCredit = false,
  ) {}

  /** Bytes written but not yet sent, waiting for credit. */
  get bufferedBytes(): number {
    return this.queue.reduce((sum, chunk) => sum + chunk.length, 0);
  }

  write(data: Uint8Array): void {
    if (this.closed) throw new ProtocolError("channel is closed");
    if (data.length > 0) this.queue.push(data);
    this.flush();
  }

  /**
   * Closes the channel at once. Data still waiting for credit is discarded,
   * so to deliver everything, close from `onDrain` or once `bufferedBytes`
   * is 0.
   */
  close(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.sendControl({
      type: "stream.close",
      channelId: this.channelId,
      reason,
    });
    this.onClose?.(reason);
  }

  /** Lets the peer send `bytes` more. */
  credit(bytes: number): void {
    if (this.closed || bytes <= 0) return;
    this.receiveWindow += bytes;
    this.sendControl({
      type: "stream.credit",
      channelId: this.channelId,
      bytes,
    });
  }

  /** Called by the connection's owner for each binary frame on this channel. */
  receive(payload: Uint8Array): void {
    if (this.closed) return;
    if (payload.length > this.receiveWindow) {
      this.close("peer sent more than its credit");
      return;
    }
    this.receiveWindow -= payload.length;
    this.onData?.(payload);
    if (!this.manualCredit) this.credit(payload.length);
  }

  /** Called by the connection's owner for `stream.credit`. */
  granted(bytes: number): void {
    this.sendWindow += bytes;
    this.flush();
  }

  /** Called by the connection's owner for `stream.close` or a dropped connection. */
  ended(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.onClose?.(reason);
  }

  private flush(): void {
    if (this.queue.length === 0) return;
    while (this.queue.length > 0 && this.sendWindow > 0) {
      const chunk = this.queue[0] as Uint8Array;
      const part =
        chunk.length <= this.sendWindow
          ? chunk
          : chunk.subarray(0, this.sendWindow);
      if (part === chunk) this.queue.shift();
      else this.queue[0] = chunk.subarray(part.length);
      this.sendWindow -= part.length;
      this.sendFrame(encodeStreamFrame(this.channelId, part));
    }
    if (this.queue.length === 0) this.onDrain?.();
  }
}

/**
 * Splits a channel's bytes into lines, for newline-delimited JSON such as the
 * turn messages on an `agent-events` channel. A line may span several frames.
 */
export class LineDecoder {
  private readonly decoder = new TextDecoder();
  private buffered = "";

  /** Returns every line completed by `data`, without its newline. */
  push(data: Uint8Array): string[] {
    this.buffered += this.decoder.decode(data, { stream: true });
    const lines = this.buffered.split("\n");
    this.buffered = lines.pop() ?? "";
    return lines.filter((line) => line.length > 0);
  }
}

/** Encodes one newline-delimited JSON message. */
export function encodeLine(message: unknown): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(message)}\n`);
}
