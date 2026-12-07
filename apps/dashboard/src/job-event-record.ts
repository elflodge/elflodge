import {
  JOB_CANCELLED,
  JOB_FAILED,
  JOB_PAUSED,
  JOB_RECOVERED,
  JOB_RESUMED,
  JOB_STARTED,
  JOB_SUCCEEDED,
  jobEndingSchema,
  openJobFailureSchema,
  jobOpeningSchema,
  jobPauseSchema,
  jobSuccessSchema,
  type JobEvent,
} from "contract";
import * as z from "zod/mini";

import { JOB_LIFECYCLE } from "./job-lifecycle.ts";

// The contract keeps an open journal record. Read only what the row shows, leaving the original
// Event available when an extension or a later Runner writes a different shape.
const conversation = z.object({
  owner: z.optional(z.object({ conversationId: z.int() })),
  parent: z.optional(z.object({ conversationId: z.int(), at: z.int() })),
});
const text = z.object({ type: z.literal("text"), text: z.string() });
const image = z.object({ type: z.literal("image"), mimeType: z.string() });
const thinking = z.object({
  type: z.literal("thinking"),
  thinking: z.string(),
  redacted: z.optional(z.boolean()),
});
const toolCall = z.object({
  type: z.literal("toolCall"),
  name: z.string(),
  id: z.string(),
  arguments: z.record(z.string(), z.unknown()),
  argumentsError: z.optional(z.string()),
});
export type EventToolCall = z.infer<typeof toolCall>;

const time = z.pick(jobOpeningSchema, { timestamp: true });
const user = z.extend(time, {
  role: z.literal("user"),
  content: z.union([z.string(), z.array(z.discriminatedUnion("type", [text, image]))]),
});
const assistant = z.extend(time, {
  role: z.literal("assistant"),
  content: z.array(z.discriminatedUnion("type", [text, thinking, toolCall])),
  stopReason: z.string(),
  errorMessage: z.optional(z.string()),
  provider: z.string(),
  model: z.string(),
  usage: z.object({
    totalTokens: z.number(),
    cost: z.object({ total: z.number(), totalFromProvider: z.optional(z.boolean()) }),
  }),
});
const toolResult = z.extend(time, {
  role: z.literal("toolResult"),
  content: z.array(z.discriminatedUnion("type", [text, image])),
  toolCallId: z.string(),
  toolName: z.string(),
  isError: z.boolean(),
});
const entry = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal([JOB_STARTED, JOB_RESUMED, JOB_RECOVERED]), data: jobOpeningSchema }),
  z.object({ kind: z.literal(JOB_PAUSED), data: jobPauseSchema }),
  z.object({ kind: z.literal(JOB_CANCELLED), data: jobEndingSchema }),
  z.object({ kind: z.literal(JOB_FAILED), data: openJobFailureSchema }),
  z.object({ kind: z.literal(JOB_SUCCEEDED), data: jobSuccessSchema }),
  z.object({ kind: z.literal("pi.assistant"), model: z.tuple([assistant]) }),
  z.object({ kind: z.literal("pi.user"), model: z.tuple([user]) }),
  z.object({
    kind: z.literal("pi.tool-result"),
    model: z.tuple([toolResult]),
    data: z.optional(
      z.catch(
        z.object({
          diagnostics: z.optional(z.array(z.object({ severity: z.string(), message: z.string() }))),
        }),
        {},
      ),
    ),
  }),
  z.object({
    kind: z.literal("pi.compaction"),
    model: z.tuple([user]),
    data: z.object({ reason: z.string() }),
  }),
  z.object({ kind: z.literal("pi.reset"), model: z.optional(z.tuple([user])) }),
  z.object({
    kind: z.literal("pi.system"),
    model: z.tuple([z.extend(time, { role: z.literal("system") })]),
  }),
]);

function eventDetails(record: z.infer<typeof entry> | undefined) {
  if (!record) return {};
  switch (record.kind) {
    case JOB_STARTED:
    case JOB_RESUMED:
    case JOB_RECOVERED:
      return { runId: record.data.runId, timestamp: record.data.timestamp };
    case JOB_PAUSED:
    case JOB_CANCELLED:
    case JOB_FAILED:
    case JOB_SUCCEEDED:
      return { timestamp: record.data.timestamp };
    default: {
      const message = record.model?.[0];
      return { message, timestamp: message?.timestamp };
    }
  }
}

export function readJobEvent(event: JobEvent) {
  const parsed = event.type === "entry" ? z.safeParse(entry, event.record) : undefined;
  const record = parsed?.data;
  const relation =
    event.type === "conversation" ? z.safeParse(conversation, event.record).data : undefined;
  const { message, runId, timestamp } = eventDetails(record);
  const conversationId = event.type === "conversation" ? event.id : event.record["conversationId"];
  return {
    event,
    id: event.id,
    kind: event.type === "conversation" ? "conversation" : event.record.kind,
    record,
    relation,
    // A new kind fails at the discriminator. A known kind can fail within its model or data.
    unreadable:
      event.type === "conversation"
        ? !relation
        : !!parsed?.error && parsed.error.issues[0]?.path[0] !== "kind",
    ownerId: relation?.owner?.conversationId,
    conversationId: typeof conversationId === "number" ? conversationId : undefined,
    at: timestamp === undefined ? undefined : new Date(timestamp),
    runId,
    providerModel:
      message?.role === "assistant" ? `${message.provider}/${message.model}` : undefined,
    lifecycle: record && JOB_LIFECYCLE.get(record.kind),
    isError:
      record?.kind === JOB_FAILED ||
      (message?.role === "assistant" &&
        (message.stopReason === "error" ||
          message.content.some(
            (part) => part.type === "toolCall" && part.argumentsError !== undefined,
          ))) ||
      (message?.role === "toolResult" && message.isError),
  };
}

export type ReadJobEvent = ReturnType<typeof readJobEvent>;
