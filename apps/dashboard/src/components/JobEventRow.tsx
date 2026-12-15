import { ChevronRight, CircleX } from "@lucide/solid";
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
import * as z from "zod/mini";

import { buttonVariants } from "~/components/ui/button";
import { CodeBlock, CodeBlockContent } from "~/components/ui/code-block";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";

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

function Code(props: { text: string; label: string; wraps?: boolean; error?: boolean }) {
  return (
    <CodeBlock size="sm" variant={props.error ? "destructive" : "default"}>
      <CodeBlockContent
        aria-label={props.label}
        wrap={props.wraps || props.error}
        class="data-wrap:wrap-anywhere"
      >
        {props.text}
      </CodeBlockContent>
    </CodeBlock>
  );
}

// Only use a custom view when it accounts for every argument. An extra option
// such as a bash timeout must still be visible in the JSON.
const formattedCall = z.discriminatedUnion("name", [
  z.object({ name: z.literal("bash"), arguments: z.strictObject({ command: z.string() }) }),
  z.object({
    name: z.literal("write"),
    arguments: z.strictObject({ path: z.string(), content: z.string() }),
  }),
]);

function Call(props: { call: EventToolCall }) {
  function argumentsBody() {
    const { id } = props.call;
    const call = z.safeParse(formattedCall, props.call).data;
    if (!call) {
      return (
        <Code text={JSON.stringify(props.call.arguments, null, 2)} label={`Arguments of ${id}`} />
      );
    }
    if (call.name === "bash") {
      return <Code text={call.arguments.command} label={`Command for ${id}`} wraps />;
    }
    const { path, content } = call.arguments;
    return (
      <>
        <p>
          to <code>{path}</code>, {formatLines(content)}
        </p>
        <Code text={content} label={`What ${id} writes`} />
      </>
    );
  }
  return (
    <div class="space-y-1">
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

function toolResult(record: Extract<ReadJobEvent["record"], { kind: "pi.tool-result" }>) {
  const { isError, content } = record.model[0];
  if (!isError) {
    const text = messageText(content);
    return { text: text.trim() ? text : undefined };
  }
  const diagnostics = record.data?.diagnostics ?? [];
  // pi appends its rendered diagnostics as the last content part. Keep the failure visible
  // and the rest, including any path to spilled output, available in the disclosure.
  const output = messageText(diagnostics.length ? content.slice(0, -1) : content);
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
        summary: `Output · ${formatLines(text)}`,
        content: () => <Code text={text} label={`Output in Event ${row.id}`} />,
      };
    }
    case "pi.user":
    case "pi.compaction":
    case "pi.reset": {
      const text = record.model && messageText(record.model[0].content);
      if (!text?.trim()) return undefined;
      return {
        summary: `Message · ${formatLines(text)}`,
        content: () => <p class="max-w-prose whitespace-pre-wrap">{text}</p>,
      };
    }
    case "pi.tool-result": {
      const { text } = toolResult(record);
      const { toolCallId } = record.model[0];
      if (text === undefined) return undefined;
      return {
        summary: `Result · ${formatLines(text)}`,
        content: () => (
          <Code text={text} label={`Result of ${toolCallId}`} wraps={!text.includes("\n")} />
        ),
      };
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
      const calls = parts.filter((part) => part.type === "toolCall");
      let summary = "Thinking";
      if (calls[0]) {
        const label =
          calls.length === 1
            ? `${calls[0].name} arguments`
            : `${formatCount(calls.length)} tool calls`;
        summary = calls.length === parts.length ? capitalize(label) : `Thinking and ${label}`;
      }
      return {
        summary,
        content: () => (
          <For each={parts}>
            {(part) =>
              part.type === "toolCall" ? (
                <Call call={part} />
              ) : (
                <p class="max-w-prose whitespace-pre-wrap text-muted-foreground">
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
          <p class="text-muted-foreground">
            run <code title={record.data.runId}>{props.shortRunId}</code> on a Runner at version{" "}
            {record.data.runnerVersion}
          </p>
        );
      case JOB_FAILED:
        return (
          <div class="space-y-1 text-muted-foreground">
            <FailureReason reason={record.data.reason} />
            <Show when={FAILURE_WORDS.get(record.data.reason)}>{(words) => <> — {words()}</>}</Show>
            {record.data.message && (
              <Code
                error
                text={record.data.message}
                label={`Failure message in Event ${props.row.id}`}
              />
            )}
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
      case "pi.tool-result": {
        const { error, text } = toolResult(record);
        if (error !== undefined) {
          return (
            <Code error text={`Error. ${error}`} label={`Tool error in Event ${props.row.id}`} />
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
                if (part.type === "text")
                  return <p class="max-w-prose whitespace-pre-wrap">{part.text}</p>;
                if (part.type === "toolCall" && part.argumentsError !== undefined) {
                  return (
                    <div class="space-y-1">
                      <p>
                        Tool call <b>{part.name}</b> <code>{part.id}</code> with invalid arguments
                      </p>
                      <Code
                        error
                        text={part.argumentsError}
                        label={`Invalid arguments of ${part.id}`}
                      />
                    </div>
                  );
                }
                return undefined;
              }}
            </For>
            <Show when={agentStop(message.stopReason)}>{(stop) => <p>{stop()}</p>}</Show>
            {message.errorMessage && (
              <Code
                error
                text={message.errorMessage}
                label={`Model error in Event ${props.row.id}`}
              />
            )}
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
  function label() {
    return (
      <strong class={["block", { "text-destructive": props.row.isError }]}>
        <Show when={props.row.isError}>
          <CircleX />{" "}
        </Show>
        {props.subAgent && "Sub-agent: "}
        {eventLabel(props.row)}
      </strong>
    );
  }
  function shown() {
    return (
      <ShownContent
        row={props.row}
        shortRunId={props.shortRunId}
        currentOutput={props.currentOutput}
      />
    );
  }
  return (
    <li
      class={[
        "ev items-start gap-x-2 gap-y-1 border-t px-1 py-2 wrap-anywhere sm:gap-x-3 sm:gap-y-0",
        {
          "is-runner": !!props.row.lifecycle,
          "is-error": props.row.isError,
        },
      ]}
    >
      {/* Use the row’s padding for the link target. It has a column to itself. */}
      <a
        class="stands-alone -my-0.5 justify-self-start font-mono touch:-my-2"
        id={`event-${props.row.id}`}
        href={`#event-${props.row.id}`}
        aria-label={`Event ${props.row.id}`}
        onClick={props.onFollow}
      >
        {props.row.id}
      </a>
      <span class="self-center text-xs text-muted-foreground sm:self-start sm:pt-1">
        <Show when={props.row.at}>{(at) => <Instant value={at()} format={TIME_SECONDS} />}</Show>
      </span>
      <div
        class={[
          "min-w-0 space-y-1 max-sm:col-start-2",
          { "border-s border-muted-foreground ps-3": !!props.subAgent },
        ]}
      >
        <Show
          when={folded()}
          keyed
          fallback={
            <>
              {label()}
              {shown()}
            </>
          }
        >
          {(payload) => (
            <Collapsible class="space-y-1" open={props.open} onOpenChange={props.onOpenChange}>
              <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                {label()}
                <CollapsibleTrigger
                  class={buttonVariants({ variant: "ghost", class: "group min-w-0 max-w-full" })}
                >
                  <ChevronRight class="group-data-open:rotate-90" />
                  <span class="truncate">{payload.summary}</span>
                  <span class="sr-only">(Event {props.row.id})</span>
                </CollapsibleTrigger>
              </div>
              {shown()}
              <CollapsibleContent class="space-y-1">{payload.content()}</CollapsibleContent>
            </Collapsible>
          )}
        </Show>
      </div>
      <Show when={assistant()}>
        {(message) => (
          <div class="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground max-sm:col-start-2 sm:grid sm:gap-0 sm:text-end">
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
