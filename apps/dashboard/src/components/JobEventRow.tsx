import type { JSX } from "@solidjs/web";
import {
  JOB_CANCELLED,
  JOB_FAILED,
  JOB_PAUSED,
  JOB_RECOVERED,
  JOB_RESUMED,
  JOB_STARTED,
  JOB_SUCCEEDED,
} from "contract";
import { capitalize } from "effect/String";
import { For, Show, createMemo } from "solid-js";

import { buttonVariants } from "~/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import { cn } from "~/lib/utils";

import { TIME_SECONDS, formatCount, formatUsd, plural } from "../format.ts";
import type { EventToolCall, ReadJobEvent } from "../job-event-record.ts";
import { Instant } from "./Instant.tsx";
import { FAILURE_WORDS, FailureReason, unknownWord } from "./JobStatus.tsx";
import { countLines } from "./TextPreview.tsx";

interface RowProps {
  row: ReadJobEvent;
  shortRunId?: string;
  subAgent?: boolean;
  currentOutput?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onFollow: (event: MouseEvent & { currentTarget: HTMLAnchorElement }) => void;
}

function formatLines(text: string) {
  const count = countLines(text);
  return `${formatCount(count)} ${plural(count, "line", "lines")}`;
}

/** The first line with words, cut so that one long line does not become a control's whole name. */
function excerpt(text: string) {
  const line = text.trim().split("\n", 1)[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 120)}…` : line;
}

function Code(props: { text: string; label: string; wraps?: boolean }) {
  return (
    <pre class={["code", { wraps: !!props.wraps }]} tabindex="0" aria-label={props.label}>
      {props.text}
    </pre>
  );
}

function callSummary({ name, arguments: args }: EventToolCall) {
  const subject =
    name === "bash" && typeof args["command"] === "string"
      ? args["command"]
      : name === "write" && typeof args["path"] === "string"
        ? args["path"]
        : Object.keys(args).length
          ? JSON.stringify(args)
          : "";
  return `calls ${name}${subject && `: ${excerpt(subject)}`}`;
}

function Call(props: { call: EventToolCall }) {
  function argumentsBody() {
    const { name, id, arguments: args } = props.call;
    if (name === "bash" && Object.keys(args).length === 1 && typeof args["command"] === "string")
      return <Code text={args["command"]} label={`Command for ${id}`} wraps />;
    if (
      name === "write" &&
      Object.keys(args).length === 2 &&
      typeof args["path"] === "string" &&
      typeof args["content"] === "string"
    ) {
      return (
        <>
          <p>
            to <code>{args["path"]}</code>, {formatLines(args["content"])}
          </p>
          <Code text={args["content"]} label={`What ${id} writes`} />
        </>
      );
    }
    return <Code text={JSON.stringify(args, null, 2)} label={`Arguments of ${id}`} />;
  }
  return (
    <div class="call">
      <p>
        Tool call <b>{props.call.name}</b> <code>{props.call.id}</code>
      </p>
      {argumentsBody()}
    </div>
  );
}

type MessageContent =
  | string
  | ({ type: "text"; text: string } | { type: "image"; mimeType: string })[];

function messageText(content: MessageContent) {
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : `An image, ${part.mimeType}`))
    .join("\n");
}

function agentStop(reason: string) {
  switch (reason) {
    case "stop":
      return "ending its turn";
    case "length":
      return "cut at the model’s output limit";
    case "error":
      return "Error";
    case "aborted":
      return "stopped";
    case "deferred":
      return "deferred";
    case "pending":
      return "pending";
    default:
      return "";
  }
}

function eventLabel(row: ReadJobEvent) {
  const record = row.record;
  if (row.kind === "conversation" && row.relation) {
    const { owner, parent } = row.relation;
    const parts = [];
    if (owner) parts.push(`a sub-agent of conversation ${owner.conversationId}`);
    if (parent) parts.push(`a fork of conversation ${parent.conversationId} at Event ${parent.at}`);
    return `Conversation ${row.id} begins: ${parts.length ? parts.join(", ") : "the job’s own"}`;
  }
  if (row.lifecycle) return `Runner: ${row.lifecycle.label}`;
  switch (record?.kind) {
    case "pi.user":
      return "Message to the agent";
    case "pi.assistant":
      return "Agent";
    case "pi.tool-result": {
      const [{ toolCallId, toolName }] = record.model;
      return `Tool result of ${toolCallId}, ${toolName}`;
    }
    case "pi.compaction":
      return `Compaction (${record.data.reason})`;
    case "pi.reset":
      return "Context reset";
    case "pi.system":
      return "The agent’s instructions or tools were recorded";
    default:
      return row.unreadable
        ? `The Event’s record could not be read: ${row.kind}`
        : `Event kind: ${unknownWord(row.kind)}`;
  }
}

/** What stands behind a row's one disclosure: its trigger's words, and what opens. */
interface Folded {
  summary: string;
  content: () => JSX.Element;
}

function foldedText(text: string, content: () => JSX.Element): Folded {
  return { summary: `${formatLines(text)}: ${excerpt(text)}`, content };
}

/** A message whose trigger would already say all of it has nothing to fold. */
function isShort(text: string) {
  return excerpt(text) === text.trim();
}

function toolResult(record: Extract<ReadJobEvent["record"], { kind: "pi.tool-result" }>) {
  const message = record.model[0];
  if (!message.isError) {
    const text = messageText(message.content);
    return { text: text.trim() ? text : undefined };
  }
  const diagnostics = record.data?.diagnostics ?? [];
  // pi appends its rendered diagnostics as the last content part. Keep the failure visible
  // and the rest, including any path to spilled output, available in the disclosure.
  const output = messageText(diagnostics.length ? message.content.slice(0, -1) : message.content);
  const errors = diagnostics.filter(({ severity }) => severity === "error");
  const error = errors.length ? errors.map(({ message }) => message).join("\n") : output;
  const notes = diagnostics
    .filter(({ severity }) => severity !== "error")
    .map(({ severity, message }) => `[${severity}] ${message}`);
  const text = [output.trim() === error.trim() ? "" : output, ...notes].filter(Boolean).join("\n");
  return { error, text: text || undefined };
}

function foldedContent(row: ReadJobEvent, currentOutput?: boolean): Folded | undefined {
  const record = row.record;
  switch (record?.kind) {
    case JOB_STARTED:
    case JOB_RESUMED:
    case JOB_RECOVERED:
    case JOB_PAUSED:
    case JOB_CANCELLED:
    case JOB_FAILED:
    case "pi.system":
      return undefined;
    case JOB_SUCCEEDED: {
      if (currentOutput) return undefined;
      const text = JSON.stringify(record.data.output, null, 2);
      return {
        // The indented text's first line is often only a bracket.
        summary: `${formatLines(text)}: ${excerpt(JSON.stringify(record.data.output))}`,
        content: () => <Code text={text} label={`Output in Event ${row.id}`} />,
      };
    }
    case "pi.user":
    case "pi.compaction":
    case "pi.reset": {
      const text = record.model && messageText(record.model[0].content);
      return text === undefined || isShort(text)
        ? undefined
        : foldedText(text, () => <p class="say">{text}</p>);
    }
    case "pi.tool-result": {
      const { text } = toolResult(record);
      const { toolCallId } = record.model[0];
      return text === undefined
        ? undefined
        : foldedText(text, () => (
            <Code text={text} label={`Result of ${toolCallId}`} wraps={!text.includes("\n")} />
          ));
    }
    case "pi.assistant": {
      const parts = record.model[0].content
        .filter((part) => part.type !== "text")
        .filter((part) =>
          part.type === "toolCall"
            ? part.argumentsError === undefined
            : part.redacted || part.thinking.trim(),
        );
      if (!parts.length) return undefined;
      const summary = parts
        .map((part) => (part.type === "toolCall" ? callSummary(part) : "thinking"))
        .join("; ");
      return {
        summary: capitalize(summary),
        content: () => (
          <For each={parts}>
            {(part) =>
              part.type === "toolCall" ? (
                <Call call={part} />
              ) : (
                <p class="say thinking">
                  {part.redacted ? "The provider withheld its thinking." : part.thinking}
                </p>
              )
            }
          </For>
        ),
      };
    }
    default: {
      if (row.kind === "conversation" && row.relation) return undefined;
      const text = JSON.stringify(row.event, null, 2);
      return {
        summary: `Whole Event, ${formatLines(text)}`,
        content: () => <Code text={text} label={`Whole Event ${row.id}`} />,
      };
    }
  }
}

/** What a row always shows: what the agent said, and every failure. */
function ShownContent(props: Pick<RowProps, "row" | "shortRunId" | "currentOutput">) {
  function content() {
    const record = props.row.record;
    switch (record?.kind) {
      case JOB_STARTED:
      case JOB_RESUMED:
      case JOB_RECOVERED:
        return (
          <p class="rec">
            run <code title={record.data.runId}>{props.shortRunId}</code> on a Runner at version{" "}
            {record.data.runnerVersion}
          </p>
        );
      case JOB_FAILED:
        return (
          <div class="rec">
            <FailureReason reason={record.data.reason} />
            <Show when={FAILURE_WORDS.get(record.data.reason)}>{(words) => <> — {words()}</>}</Show>
            {record.data.message && <pre class="code wraps">{record.data.message}</pre>}
          </div>
        );
      case JOB_SUCCEEDED:
        return (
          <Show when={props.currentOutput}>
            <span>
              with its <a href="#output-or-failure">Output</a>
            </span>
          </Show>
        );
      case "pi.user":
      case "pi.compaction":
      case "pi.reset": {
        const text = record.model && messageText(record.model[0].content);
        return text !== undefined && isShort(text) && <p class="say">{text}</p>;
      }
      case "pi.tool-result": {
        const { error, text } = toolResult(record);
        if (error !== undefined) {
          return (
            <pre class="code wraps">
              <b>Error.</b> {error}
            </pre>
          );
        }
        return text === undefined && <span>No output</span>;
      }
      case "pi.assistant": {
        const message = record.model[0];
        return (
          <>
            <For each={message.content}>
              {(part) => {
                if (part.type === "text") return <p class="say">{part.text}</p>;
                if (part.type === "toolCall" && part.argumentsError !== undefined) {
                  return (
                    <div class="call">
                      <p>
                        Tool call <b>{part.name}</b> <code>{part.id}</code> with invalid arguments
                      </p>
                      <pre class="code wraps">{part.argumentsError}</pre>
                    </div>
                  );
                }
                return undefined;
              }}
            </For>
            <Show when={agentStop(message.stopReason)}>{(stop) => <p>{stop()}</p>}</Show>
            {message.errorMessage && <pre class="code wraps">{message.errorMessage}</pre>}
          </>
        );
      }
      default:
        return undefined;
    }
  }
  return <>{content()}</>;
}

export function JobEventRow(props: RowProps) {
  const assistant = () =>
    props.row.record?.kind === "pi.assistant" ? props.row.record.model[0] : undefined;
  const folded = createMemo(() => foldedContent(props.row, props.currentOutput));
  return (
    <li
      class={[
        "ev",
        {
          "is-runner": !!props.row.lifecycle,
          "is-error": props.row.isError,
          "conv-sub": !!props.subAgent,
        },
      ]}
    >
      <a
        class="ev-id stands-alone"
        id={`event-${props.row.id}`}
        href={`#event-${props.row.id}`}
        aria-label={`Event ${props.row.id}`}
        onClick={props.onFollow}
      >
        {props.row.id}
      </a>
      <span class="ev-time">
        <Show when={props.row.at}>{(at) => <Instant value={at()} format={TIME_SECONDS} />}</Show>
      </span>
      <div class="ev-body">
        <strong>
          <Show when={props.row.isError}>
            <span class="mark mark-failed" aria-hidden="true" />{" "}
          </Show>
          {props.subAgent && "Sub-agent: "}
          {eventLabel(props.row)}
        </strong>
        <ShownContent
          row={props.row}
          shortRunId={props.shortRunId}
          currentOutput={props.currentOutput}
        />
        <Show when={folded()} keyed>
          {(payload) => (
            <Collapsible class="contents" open={props.open} onOpenChange={props.onOpenChange}>
              <CollapsibleTrigger
                class={cn(
                  buttonVariants({ variant: "ghost", size: "sm" }),
                  "group -my-1 min-w-0 flex-[1_1_16rem] justify-start px-1 font-normal touch:my-0",
                )}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                  class="group-data-open:rotate-90"
                >
                  <path d="m9 18 6-6-6-6" />
                </svg>
                <span class="truncate">{payload.summary}</span>
                <span class="vh">(Event {props.row.id})</span>
              </CollapsibleTrigger>
              <CollapsibleContent class="ev-folded">{payload.content()}</CollapsibleContent>
            </Collapsible>
          )}
        </Show>
      </div>
      <Show when={assistant()}>
        {(message) => (
          <div class="ev-rail">
            <span>
              {formatUsd(message().usage.cost.total)}{" "}
              <span class="unit">
                {message().usage.cost.totalFromProvider ? "USD" : "USD, est."}
              </span>
            </span>
            <span>
              {formatCount(message().usage.totalTokens)} <span class="unit">tokens</span>
            </span>
            <code>{props.row.providerModel}</code>
          </div>
        )}
      </Show>
    </li>
  );
}
