import type { ContentBlock } from "@holographic-donkey/protocol";
import type { Usage } from "../api.ts";
import { formatTokens } from "../ui.tsx";
import type {
  PartialBlock,
  Timeline,
  TimelineItem,
  ToolResult,
  Turn,
} from "./timeline.ts";

// Every string from the agent or a user goes into the page as a React text
// node, never as HTML.

type Props = {
  timeline: Timeline;
  /** The display name for a user ID. */
  userName: (userId: string) => string;
  /**
   * The usage the API billed to a turn's sender, from its `Turn`. Without it,
   * a turn shows the token counts from Claude Code's `result` event.
   */
  billed?: (turnId: string) => Usage | undefined;
  /**
   * The sender of a turn, from its `Turn`. The page uses it when the stream
   * has no `turn.started` for the turn, such as a turn that failed before it
   * started.
   */
  sender?: (turnId: string) => string | undefined;
};

export function ThreadTimeline({ timeline, userName, billed, sender }: Props) {
  return (
    <div className="timeline">
      {timeline.turns.map((turn) => (
        <TurnView
          key={turn.turnId}
          turn={turn}
          userName={userName}
          billed={billed}
          senderUserId={turn.senderUserId ?? sender?.(turn.turnId)}
        />
      ))}
      {timeline.invalidCount > 0 && (
        <p className="notice" role="status">
          Skipped {timeline.invalidCount} message
          {timeline.invalidCount === 1 ? "" : "s"} from the server that did not
          match the agent event format.
        </p>
      )}
    </div>
  );
}

const statusLabel: Record<Turn["status"], string> = {
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

function TurnView({
  turn,
  userName,
  billed,
  senderUserId,
}: {
  turn: Turn;
  userName: (userId: string) => string;
  billed: Props["billed"];
  senderUserId: string | undefined;
}) {
  const sender =
    senderUserId === undefined ? "Unknown sender" : userName(senderUserId);
  return (
    <article
      className={`turn turn-${turn.status}`}
      data-turn-id={turn.turnId}
      aria-label={`Turn from ${sender}`}
    >
      <header className="turn-header">
        <span className="turn-sender">{sender}</span>
        <span className={`turn-status status-${turn.status}`}>
          {statusLabel[turn.status]}
        </span>
        <TurnUsage turn={turn} billed={billed?.(turn.turnId)} />
      </header>
      {turn.items.map((item) => (
        <ItemView key={item.key} item={item} />
      ))}
      {turn.partial.map((block) => (
        <PartialView key={`${block.messageId}.${block.index}`} block={block} />
      ))}
      {turn.status === "failed" && turn.reason && (
        <p className="turn-reason" role="alert">
          {turn.reason}
        </p>
      )}
    </article>
  );
}

function TurnUsage({ turn, billed }: { turn: Turn; billed?: Usage }) {
  let input: number;
  let output: number;
  let title: string;
  if (billed) {
    input =
      billed.inputTokens +
      billed.cacheCreationInputTokens +
      billed.cacheReadInputTokens;
    output = billed.outputTokens;
    title = "Tokens billed to this turn's sender";
  } else if (turn.usage) {
    input =
      turn.usage.input_tokens +
      (turn.usage.cache_creation_input_tokens ?? 0) +
      (turn.usage.cache_read_input_tokens ?? 0);
    output = turn.usage.output_tokens;
    title = "Tokens Claude Code reported for this turn";
  } else {
    return null;
  }
  return (
    <span className="turn-usage" title={title}>
      {formatTokens(input)} in · {formatTokens(output)} out
    </span>
  );
}

function ItemView({ item }: { item: TimelineItem }) {
  switch (item.kind) {
    case "prompt":
      return <p className="item-prompt">{item.text}</p>;
    case "text":
      return <p className="item-text">{item.text}</p>;
    case "thinking":
      return (
        <details className="item-thinking">
          <summary>Thinking</summary>
          {item.text === "" ? (
            <p className="muted">The model did not share its thinking.</p>
          ) : (
            <p>{item.text}</p>
          )}
        </details>
      );
    case "tool":
      return (
        <details className="item-tool" open>
          <summary>
            <span className="tool-name">{item.name}</span>{" "}
            <span className="tool-summary">{toolSummary(item.input)}</span>
            {item.result === null ? (
              <span className="tool-state">running</span>
            ) : item.result.isError ? (
              <span className="tool-state tool-error">error</span>
            ) : null}
          </summary>
          <pre className="tool-input">{json(item.input)}</pre>
          {item.result && <ToolResultView result={item.result} />}
        </details>
      );
    case "error":
      return <p className="item-error">Claude Code stopped: {item.detail}</p>;
    case "unknown":
      return (
        <details className="item-unknown">
          <summary>Unsupported {item.label}</summary>
          <pre>{json(item.value)}</pre>
        </details>
      );
  }
}

function ToolResultView({ result }: { result: ToolResult }) {
  const text =
    typeof result.content === "string"
      ? result.content
      : result.content.map(blockText).join("\n");
  return (
    <pre className={result.isError ? "tool-result tool-error" : "tool-result"}>
      {text}
    </pre>
  );
}

function PartialView({ block }: { block: PartialBlock }) {
  return (
    <p
      className={
        block.kind === "text"
          ? "item-text streaming"
          : "item-thinking streaming"
      }
    >
      {block.text}
    </p>
  );
}

function blockText(block: ContentBlock): string {
  if (block.type === "text" && typeof block.text === "string")
    return block.text;
  return json(block);
}

/** A short hint for a tool call, such as the file path it writes. */
function toolSummary(input: Record<string, unknown>): string {
  for (const key of ["file_path", "path", "command", "pattern", "url"]) {
    const value = input[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) ?? String(value);
}
