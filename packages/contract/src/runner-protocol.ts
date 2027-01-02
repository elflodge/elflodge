import { error } from "@orpc/contract";
import { openapi } from "@orpc/openapi";
import * as z from "zod/mini";

import {
  artifactPathSchema,
  artifactSchema,
  availableModelsSchema,
  blobRefSchema,
  fileDownloadSchema,
  filePathSchema,
  jobIdSchema,
  jobRefSchema,
  jsonTextSchema,
  listedInputFileSchema,
  modelBudgetUsdSchema,
  modelSettingsSchema,
  inputSchema,
  instructionsSchema,
  outputContractSchema,
  runTimeoutSecondsSchema,
  textSchema,
  uploadRequestShape,
} from "./job.ts";
import { api, byKey, forOrganization, NotFound } from "./procedure.ts";
import { jobSecretSchema, secretNameSchema, secretVariableSchema } from "./secret.ts";

// The protocol between a Runner and the hub (ADR 0026): the Runner's WebSocket and its HTTP
// calls, `runnerHttpContract`. The socket carries JSON-RPC 2.0, one object per text message, with
// each method's params and result as schemas here. The Runner sends the requests and the hub answers
// each with the full desired state of the Runner's jobs; the hub itself only sends the notification
// that the Runner should sync now.

/**
 * The protocol version, as the WebSocket subprotocol the Runner offers and the hub selects. Within
 * a version only fields are added, which a receiver ignores; from 1.0, a new method or a new value in
 * a closed set bumps it. Before 1.0 a release may change the protocol within its version, and the hub
 * supports one version at a time.
 */
export const RUNNER_PROTOCOL_VERSION = "elflodge.v1";
/** The versions this hub supports, newest first. */
export const RUNNER_PROTOCOL_VERSIONS = [RUNNER_PROTOCOL_VERSION] as const;

/**
 * The `code` in the body of the hub's 400 when a Runner offers no version the hub supports; the body
 * also lists the versions it `supported`. Either side upgrading, or the hub rolling back, resolves
 * it, so the Runner logs what to upgrade and keeps retrying as it does other refusals.
 */
export const PROTOCOL_UNSUPPORTED = "protocolUnsupported";

/**
 * The hub's refusal of a Runner's socket before it opens, as the Runner reads it: Problem Details
 * with a `code`, and for an unsupported version the versions the hub supports.
 */
export const socketRefusalSchema = z.looseObject({
  code: z.string(),
  supported: z.optional(z.array(z.string())),
});
export type SocketRefusal = z.infer<typeof socketRefusalSchema>;

/**
 * The version the hub selects from the `Sec-WebSocket-Protocol` header a Runner offers: the newest
 * the hub supports, or `undefined` when it supports none the Runner offered.
 */
export function selectProtocolVersion(offered: string | null): string | undefined {
  const versions = new Set((offered ?? "").split(",").map((version) => version.trim()));
  return RUNNER_PROTOCOL_VERSIONS.find((version) => versions.has(version));
}

/**
 * What the hub wants done with a run, which only ever moves forward: `run`, then `pause` or
 * `cancel`. Resuming a job is a new run.
 */
export const intentSchema = z.enum(["run", "pause", "cancel"]);
export type Intent = z.infer<typeof intentSchema>;

/**
 * One run of a job on the Runner, under the ID the hub gave it when it placed the job there or
 * resumed it. Its reports apply only while it is the job's current one.
 */
const runRefSchema = z.object({ jobId: jobIdSchema, runId: z.uuid() });
export type RunRef = z.infer<typeof runRefSchema>;

/**
 * Where the hub's copy of a job's journal ends: the ID of the last record it has stored, 0 before
 * any. Record IDs count up from 1 with gaps, in the order the journal committed them.
 */
const positionSchema = z.int().check(z.nonnegative());

/**
 * A job as the Runner needs it to run the job: its Batch's agent's model, instructions, null for
 * none, and Output contract, the job's input, null for a job that gives only its own files, and its
 * Input files, its Batch's and its own, by path, digest and size, never their bytes, which the
 * Runner downloads from the hub (`runnerHttpContract.downloadInputFile`), so an answer stays small whatever the files' size.
 */
export const jobContentSchema = z.object({
  model: modelSettingsSchema,
  instructions: z.nullable(instructionsSchema),
  input: z.nullable(inputSchema),
  files: z.array(listedInputFileSchema),
  outputContract: outputContractSchema,
});
export type JobContent = z.infer<typeof jobContentSchema>;

/**
 * What the Runner is to do with one job. The job's content comes only with a run the Runner
 * said it does not hold and is to run, so a sync repeats runs but not their jobs' content.
 */
const runSchema = z.object({
  ...runRefSchema.shape,
  intent: intentSchema,
  job: z.optional(jobContentSchema),
  /** The hub's position in the job's journal, which the Runner reads after. */
  position: positionSchema,
  /**
   * How long the run may work, in seconds, from when its agent starts on the Runner: the job's
   * `runTimeoutSeconds`.
   */
  runTimeoutSeconds: runTimeoutSecondsSchema,
  /** The job's `modelBudgetUsd`, which its usage is checked against before each model call. */
  modelBudgetUsd: modelBudgetUsdSchema,
  /**
   * The Secrets the job's Batch names, each with the variable the job finds it under, and when it was
   * last set, or null for one that is deleted, which the Runner forgets. Never their values, which the Runner reads apart
   * (`runnerHttpContract.readJobSecrets`) when it holds none or an earlier one.
   */
  secrets: z.array(
    z.object({
      variable: secretVariableSchema,
      name: secretNameSchema,
      setAt: z.nullable(z.string()),
    }),
  ),
});
export type Run = z.infer<typeof runSchema>;

/**
 * The hub's answer to a sync or a report: the full desired state of the Runner's jobs, and the
 * jobs whose files it is to delete from its host, every run's: deleted jobs, and jobs that can never
 * be resumed. Not always all of them: the rest follow as it reports these deleted.
 */
export const desiredStateSchema = z.object({
  runs: z.array(runSchema),
  deletions: z.array(jobIdSchema),
});
export type DesiredState = z.infer<typeof desiredStateSchema>;

/** What the Runner tells the hub about what it can take on, in every sync and report. */
const loadSchema = z.object({
  /** The runs the Runner holds, running or not. */
  held: z.array(runRefSchema),
  /** How many more jobs the Runner can take. */
  free: z.int().check(z.nonnegative()),
  /**
   * The models the Runner offers and their thinking levels, in place of those it reported before;
   * absent when it has nothing new to say. It says them on each new connection, when they change, as
   * after a sign-in, and again at every sync interval.
   */
  availableModels: z.optional(availableModelsSchema),
});
export type Load = z.infer<typeof loadSchema>;

/**
 * The kinds of the entries the Runner adds to a job's journal about the job, each naming what
 * happened to it: its start, each recovery after a Runner restart, each pause and resume, and its
 * end, one kind per outcome. The hub reads the job's lifecycle from them, as they reach it
 * with the job's other events.
 */
export const JOB_STARTED = "elflodge.job.started";
export const JOB_RECOVERED = "elflodge.job.recovered";
export const JOB_PAUSED = "elflodge.job.paused";
export const JOB_RESUMED = "elflodge.job.resumed";
export const JOB_SUCCEEDED = "elflodge.job.succeeded";
export const JOB_FAILED = "elflodge.job.failed";
export const JOB_CANCELLED = "elflodge.job.cancelled";

/**
 * A time the Runner records in Unix milliseconds, within what the hub's `timestamptz` holds and a
 * date can show: from 1970 to the end of the year 9999.
 */
const timestampSchema = z.number().check(z.gte(0), z.lte(253_402_300_799_999));

/**
 * What a start, a recovery or a resume records: when, by the Runner's clock in Unix milliseconds as
 * pi-ai's messages keep time, under which run, and by which Runner.
 */
export const jobOpeningSchema = z.object({
  timestamp: timestampSchema,
  runId: z.uuid(),
  runnerVersion: z.string(),
});
export type JobOpening = z.infer<typeof jobOpeningSchema>;

/** What a pause records: when. Only a caller's pause request pauses a job. */
export const jobPauseSchema = z.object({ timestamp: timestampSchema });
export type JobPause = z.infer<typeof jobPauseSchema>;

/**
 * What a success records: when, the job's output, and its artifacts, which the hub already holds;
 * none from a Runner that delivers none.
 */
export const jobSuccessSchema = z.object({
  timestamp: timestampSchema,
  output: jsonTextSchema,
  artifacts: z._default(z.array(artifactSchema), []),
});
export type JobSuccess = z.infer<typeof jobSuccessSchema>;

/**
 * The most characters a failure's message holds: a provider's error can be a whole page, and the
 * Runner cuts it to this before recording it, as the kubelet cuts a termination message.
 */
export const FAILURE_MESSAGE_MAX_LENGTH = 4096;

/**
 * Why a job failed. The names follow the fault, error and failure chain (Avižienis, Laprie, Randell
 * and Landwehr, 2004): the job is what fails, and its reason names the cause, a fault inside the
 * system (`runFaulted`) or an outside service that failed it (`modelFailed`). The Runner records
 * every reason but `runnerRemoved`, which the hub records.
 */
export const failureSchema = z.object({
  reason: z.enum([
    "noOutput",
    "runTimedOut",
    "modelBudgetExceeded",
    "modelFailed",
    "runFaulted",
    "runnerRemoved",
    "journalLost",
  ]),
  message: z.optional(
    textSchema.check(
      z.maxLength(FAILURE_MESSAGE_MAX_LENGTH),
      z.describe(
        "What the cause said, where it gave text: the provider's error for `modelFailed`, what broke for `runFaulted`, and what the Runner found for `journalLost`. Cut to its first 4,096 characters.",
      ),
    ),
  ),
});
export type Failure = z.infer<typeof failureSchema>;

/** What a failure records: when, and why. */
export const jobFailureSchema = z.extend(failureSchema, { timestamp: timestampSchema });
export type JobFailure = z.infer<typeof jobFailureSchema>;

/** What a cancel records: when. */
export const jobEndingSchema = z.object({ timestamp: timestampSchema });
export type JobEnding = z.infer<typeof jobEndingSchema>;

/** A time the Runner keeps in Unix milliseconds, as pi does, as an ISO date like the job's others. */
export function isoDate(at: number): string {
  return new Date(at).toISOString();
}

/** The data of each of the Runner's own entries, by kind. */
const LIFECYCLE_DATA: ReadonlyMap<string, z.ZodMiniType> = new Map<string, z.ZodMiniType>([
  [JOB_STARTED, jobOpeningSchema],
  [JOB_RECOVERED, jobOpeningSchema],
  [JOB_RESUMED, jobOpeningSchema],
  [JOB_PAUSED, jobPauseSchema],
  [JOB_SUCCEEDED, jobSuccessSchema],
  [JOB_FAILED, jobFailureSchema],
  [JOB_CANCELLED, jobEndingSchema],
]);

/**
 * One of a job's events: a record of the job's journal, one of pi-durable's entries or
 * conversation records, unchanged under `record`. The record's fields are pi's, so `record` keeps
 * those this schema does not name.
 */
export const jobEventSchema = z
  .discriminatedUnion("type", [
    z.object({
      id: z.int().check(z.positive()),
      type: z.literal("entry"),
      record: z.looseObject({ kind: z.string() }),
      // On tool results with diagnostics, how the tool task ended. A generation can also write a result
      // for a call it never started.
      toolTaskOutcome: z.optional(z.enum(["completed", "failed", "aborted", "unstarted"])),
    }),
    z.object({
      id: z.int().check(z.positive()),
      type: z.literal("conversation"),
      record: z.looseObject({}),
    }),
  ])
  .register(z.globalRegistry, { id: "JobEvent" });
export type JobEvent = z.infer<typeof jobEventSchema>;

/**
 * pi's additive token counters of one model's or tool's usage, under pi's names: each end's Usage
 * record takes, in SQL, each counter at this end less the same name's at the job's previous end, so
 * each is checked as a number: `totalTokens` as an integer for the hub's `bigint` sum, the others as
 * integers so that records hold whole tokens.
 */
const usageTokenCounters = {
  totalTokens: z.int(),
  input: z.optional(z.int()),
  output: z.optional(z.int()),
  cacheRead: z.optional(z.int()),
  cacheWrite: z.optional(z.int()),
  cacheWrite1h: z.optional(z.int()),
  reasoning: z.optional(z.int()),
};

/**
 * pi's additive cost counters, in US dollars, under `cost`, taken as the token counters are.
 * `cost.totalFromProvider` is not one: pi's `addUsage` never updates it on a running total.
 */
const usageCostCounters = {
  total: z.number(),
  input: z.optional(z.number()),
  output: z.optional(z.number()),
  cacheRead: z.optional(z.number()),
  cacheWrite: z.optional(z.number()),
};

/** The names of pi's additive token counters (`usageTokenCounters`). */
export const USAGE_TOKEN_COUNTERS = z.keyof(z.object(usageTokenCounters)).options;

/** The names of pi's additive cost counters (`usageCostCounters`). */
export const USAGE_COST_COUNTERS = z.keyof(z.object(usageCostCounters)).options;

/**
 * One model's or tool's usage as pi-ai counts it: its additive counters, checked as numbers, and
 * other fields kept as they come.
 */
const usageSchema = z.looseObject({
  ...usageTokenCounters,
  cost: z.looseObject(usageCostCounters),
});

export type JobUsageEntry = z.infer<typeof usageSchema>;

/**
 * Usage per model (`provider/modelId`) and per tool, as pi reports it: a job's totals so far on its
 * progress, and on a Usage record what the job used since its previous end, each counter the
 * difference between the two ends' totals.
 */
export const jobUsageSchema = z.looseObject({
  models: z.record(z.string(), usageSchema),
  tools: z.record(z.string(), usageSchema),
});
export type JobUsage = z.infer<typeof jobUsageSchema>;

/**
 * A wait before another attempt: when it ends, and the error of the attempt that failed, a
 * provider's text, which the Runner makes text the hub's `jsonb` stores.
 */
const retrySchema = z.object({ at: z.iso.datetime(), error: textSchema });

/**
 * What one of a job's conversations is doing, from pi's live state (`pi.live`) and under pi's
 * names: the model call in progress, the tool calls not yet done and the compactions under way,
 * without what they have produced so far. pi records no time for a part's changes, so each part
 * has `changedAt`: when it last changed to what it is now, such as a new attempt, a retry wait
 * beginning or a tool call starting to run, as the Runner first saw it, up to a report interval
 * late. Times are the Runner's clock, as ISO dates like the job's own, where pi keeps Unix
 * milliseconds.
 */
export const conversationActivitySchema = z.object({
  conversationId: z.int().check(z.positive()),
  /** The model call: its attempt, and the wait before the next attempt after one failed. */
  generation: z.optional(
    z.object({
      attempt: z.int().check(z.positive()),
      retry: z.optional(retrySchema),
      changedAt: z.iso.datetime(),
    }),
  ),
  /** The tool calls of the current round that are not done, in call order. */
  tools: z.array(
    z.object({
      callId: z.string(),
      name: z.string(),
      status: z.enum(["pending", "running"]),
      changedAt: z.iso.datetime(),
    }),
  ),
  /** The compactions under way, and whether the model call waits for each. */
  compactions: z.array(
    z.object({
      reason: z.enum(["manual", "threshold", "overflow"]),
      blocking: z.boolean(),
      attempt: z.int().check(z.positive()),
      retry: z.optional(retrySchema),
      changedAt: z.iso.datetime(),
    }),
  ),
});
export type ConversationActivity = z.infer<typeof conversationActivitySchema>;

/** What a job's conversations doing anything are doing, one entry each; empty between steps. */
export const jobActivitySchema = z.array(conversationActivitySchema);
export type JobActivity = z.infer<typeof jobActivitySchema>;

/**
 * One of a job's events as a report brings it: the Runner's own entries carry the data their kind
 * says, which the hub reads the job's lifecycle from, so a report whose lifecycle cannot be read is
 * refused rather than misread. Stored events are read back as `jobEventSchema`, so a check
 * made here never makes a stored event unreadable.
 */
const reportedEventSchema = jobEventSchema.check(
  z.superRefine((event, context) => {
    const schema = event.type === "entry" ? LIFECYCLE_DATA.get(event.record.kind) : undefined;
    if (schema === undefined) return;
    const parsed = z.safeParse(schema, event.record["data"]);
    for (const issue of parsed.success ? [] : parsed.error.issues) {
      context.addIssue({ ...issue, path: ["record", "data", ...issue.path] });
    }
  }),
);

/**
 * A value the hub stores as `jsonb`, which refuses NUL and lone surrogates in its text, checked
 * with `jsonTextSchema`, whose issues say where.
 */
const storable = z.superRefine((value: unknown, context) => {
  const parsed = z.safeParse(jsonTextSchema, value);
  for (const issue of parsed.success ? [] : parsed.error.issues) context.addIssue({ ...issue });
});

/**
 * One job's report: the run, the intent the Runner applied, the journal's records after the
 * hub's position, and the job's usage and activity. A job the Runner never started has no
 * journal, so its pause or cancel writes nothing: it reports `pause` or `cancel` with no events,
 * and the hub holds or ends the job itself. The report is read fresh from the journal after the
 * position the hub last gave, so a report repeated after a lost answer starts from the same position.
 * The job's start and end are entries among its events, so they reach the hub with them.
 *
 * The hub applies the usage when the Runner and the job's current run match and neither total
 * is smaller than the one it stored. It applies the events, its position, the activity and a
 * failure only when `position` also matches its own, so a repeated report changes nothing.
 */
export const jobReportSchema = z
  .object({
    ...runRefSchema.shape,
    intent: intentSchema,
    /** The hub's position the Runner read the journal after. */
    position: positionSchema,
    /** Every record of the journal after `position`, in ID order; none when nothing is new. */
    events: z.array(reportedEventSchema),
    /** The job's usage totals; absent when they could not be read. */
    usage: z.optional(jobUsageSchema.check(storable)),
    /** What the job's conversations doing anything are doing; absent when it could not be read. */
    activity: z.optional(jobActivitySchema.check(storable)),
    /**
     * A failure its journal did not record, as when the journal could not be opened, was lost or the
     * Runner faulted. Sent until the hub drops the run, but only with a report that reaches the end of
     * what the journal holds, so the hub never ends a job without an entry its journal holds. It goes
     * with no events when the job's journal never held any, and when it is lost (`journalLost`): it
     * lacks the hub's last record, so nothing it holds continues the history the hub has.
     */
    failure: z.optional(jobFailureSchema),
  })
  .check(
    z.refine(
      ({ position, events }) =>
        events.every((event, index) => event.id > (events[index - 1]?.id ?? position)),
      "Each event's ID is greater than the position and than the event's before it",
    ),
  );
export type JobReport = z.infer<typeof jobReportSchema>;

/** A job's report the hub could not apply, with why, in words for people and logs. */
const refusedReportSchema = z.object({ ...runRefSchema.shape, reason: z.string() });
export type RefusedReport = z.infer<typeof refusedReportSchema>;

/**
 * What jobs on a Runner can do, as the Runner reports it: what its settings come to as it starts,
 * not the settings, which stay on the Runner, so readers need none of their rules. The hub keeps
 * the latest and shows it. How much a Runner can take on, which models it offers, and whether its
 * parts are healthy are not capabilities: they change on their own and are reported apart.
 */
export const runnerCapabilitiesSchema = z
  .object({
    runnerVersion: z.string(),
    /** The extension packages every job's agent runs with, at their installed versions. */
    extensions: z.array(z.object({ name: z.string(), version: z.optional(z.string()) })),
    /** Whether jobs may use Secrets; absent for no. */
    secrets: z.optional(z.boolean()),
    /**
     * Whether jobs may search the web, through pi-web-access. Absent when the Runner cannot tell, as
     * when the operator's own extensions search without it. Each field is a bound, not a prediction
     * of which provider or credential a search uses, which depends on each search.
     */
    webSearch: z.optional(
      z.object({
        enabled: z.boolean(),
        /**
         * The only providers searches may go to, in no particular order. Absent while search is on:
         * any provider pi-web-access finds a key for, keyless ones included.
         */
        allowedProviders: z.optional(z.array(z.string())),
        /** Present when searches may go to OpenAI. */
        openai: z.optional(
          z.object({
            /**
             * False only when the Runner confined OpenAI searches to a ChatGPT subscription's
             * sign-in itself; true whenever an API key may pay, or the Runner cannot rule it out.
             */
            mayUseApiKey: z.boolean(),
          }),
        ),
        /**
         * Present when only jobs whose model is this provider's may search, as Pi names the provider:
         * those that run on a ChatGPT subscription, which then also pays for their searches.
         */
        onlyForModelsOf: z.optional(z.string()),
      }),
    ),
  })
  .check(storable);
export type RunnerCapabilities = z.infer<typeof runnerCapabilitiesSchema>;

/** The requests a Runner makes of the hub. */
export const runnerRequests = {
  /** The first request on a new socket: who the Runner is. The hub says how often to sync. */
  hello: {
    params: z.object({
      name: z.string(),
      /**
       * What jobs on the Runner can do, as `runnerCapabilitiesSchema` describes it. Unchecked here:
       * the hub keeps none in place of a record it cannot read rather than refuse the hello, which
       * the Runner would retry forever.
       */
      capabilities: z.optional(z.unknown()),
    }),
    result: z.object({
      /** How often the Runner is to sync while nothing else prompts it; the hub's interval. */
      syncIntervalMs: z.int().check(z.nonnegative()),
      /** How often the Runner is to report its jobs' new events, a setting of the hub's deployment. */
      reportIntervalMs: z.int().check(z.positive()),
    }),
  },
  /** Asks for the desired state, offering the Runner's load; the hub places queued jobs on free slots. */
  sync: { params: loadSchema, result: desiredStateSchema },
  /**
   * Reports what became of runs, and of the deletions the hub asked for, with the load, and
   * gets the desired state back.
   */
  report: {
    params: z.object({
      ...loadSchema.shape,
      /**
       * Each job at most once. The hub reads each report on its own and refuses one it cannot apply,
       * so an item needs only to name its run here.
       */
      jobs: z
        .array(z.looseObject(runRefSchema.shape))
        .check(
          z.refine(
            (jobs) => new Set(jobs.map((job) => job.jobId)).size === jobs.length,
            "Each job appears once",
          ),
        ),
      /** The deleted jobs whose files are gone from the host, until the hub stops listing them. */
      deleted: z.array(jobIdSchema),
    }),
    result: z.object({
      ...desiredStateSchema.shape,
      /**
       * The reports the hub could not apply, each with why, in words for people and logs:
       * the rest applied. The Runner keeps such a job running and reports it again later.
       */
      refused: z.array(refusedReportSchema),
    }),
  },
};

/** The notifications the hub sends a Runner; none expects an answer. */
export const hubNotifications = {
  /** The hub has something new for the Runner, such as a queued job: sync now. */
  syncNow: z.object({}),
};

/** A newly registered Runner: its ID and its own key, which it keeps and connects with. */
export const registeredRunnerSchema = z.object({ id: z.string(), key: z.string() });
export type RegisteredRunner = z.infer<typeof registeredRunnerSchema>;

/**
 * A job's Secret the hub can no longer decrypt; its message names it. Reading again cannot help, so
 * the job fails.
 */
export const SecretUnreadable = error("CONFLICT");

/**
 * The HTTP calls only a Runner makes, beside its socket, and governed with it by the Runner
 * protocol's version (ADR 0026), not by the public API's compatibility: registering, which a Runner
 * does with a registration key, reading its jobs' Input files and uploading their artifacts. They are kept out of `apiContract`,
 * so the CLI, the OpenAPI document and the TypeScript client, which derive from it, leave them out;
 * the hub serves both.
 */
export const runnerHttpContract = {
  register: forOrganization
    .meta(
      openapi({
        method: "POST",
        path: "/runners/register",
        description:
          "Registers a new Runner, called with a registration key. Returns the Runner's ID and its own key, which the Runner keeps and connects with.",
      }),
      ...byKey({ runner: ["register"] }),
    )
    .input(
      z.object({ name: z.string().check(z.describe("The Runner's name, as the hub lists it.")) }),
    )
    .output(registeredRunnerSchema),
  downloadInputFile: api
    .errors({ [NotFound.code]: NotFound })
    .meta(
      openapi({
        method: "GET",
        path: "/jobs/{id}/input-files/{+path}",
        outputStructure: "detailed",
        responseBodyHint: "octet-stream",
        description:
          "Downloads one of a job's Input files, for the Runner the job is placed on, called with that Runner's own key. Not found when the job or the file does not exist, or the job is not placed on the calling Runner.",
      }),
      ...byKey({ runner: ["actAs"] }),
    )
    .input(
      z.object({
        ...jobRefSchema.shape,
        path: filePathSchema.check(z.describe("The Input file's path, its `/` unencoded.")),
      }),
    )
    .output(fileDownloadSchema),
  readJobSecrets: api
    .errors({ [NotFound.code]: NotFound, [SecretUnreadable.code]: SecretUnreadable })
    .meta(
      openapi({
        method: "GET",
        path: "/jobs/{id}/secrets",
        description:
          "Reads the Secrets a job may use, with their values, for the Runner the job is placed on, called with that Runner's own key. One deleted since its Batch was created is left out. Refused when one can no longer be decrypted. Not found when the job is not placed on the calling Runner.",
      }),
      ...byKey({ runner: ["actAs"] }),
    )
    .input(jobRefSchema)
    .output(z.array(jobSecretSchema)),
  uploadArtifact: api
    .errors({ BAD_REQUEST: {}, [NotFound.code]: NotFound })
    .meta(
      openapi({
        method: "PUT",
        path: "/jobs/{id}/artifacts/{+path}",
        inputStructure: "detailed",
        requestBodyHint: "octet-stream",
        description:
          "Uploads one of a job's artifacts as the request's body, for the Runner running the job, called with that Runner's own key, and answers with the digest and size of what the hub stored. The caller sees it once the job succeeds with an artifact of that path and digest. Not found when the job is not running on the calling Runner.",
      }),
      ...byKey({ runner: ["actAs"] }),
    )
    .input(
      z.object({
        params: z.object({ ...jobRefSchema.shape, path: artifactPathSchema }),
        ...uploadRequestShape,
      }),
    )
    .output(blobRefSchema),
};

/**
 * Where a Runner opens its WebSocket to the hub, sending its own key in `x-api-key`; the hub takes
 * the Runner's identity from the key.
 */
export const RUNNER_CONNECT_PATH = "/runners/connect";

/**
 * The `code` in the body of the hub's 401 when it no longer knows a Runner's key: the Runner was
 * removed, or the hub was reset. A Runner stops only on this answer and retries any other refusal,
 * which may come from a proxy in front of the hub or from a hub that cannot reach its database.
 */
export const RUNNER_NOT_FOUND = "runnerNotFound";

/** How often a Runner sends a heartbeat. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** After this long without pongs (three missed), a Runner treats the hub as gone and reconnects. */
export const HEARTBEAT_TIMEOUT_MS = 3 * HEARTBEAT_INTERVAL_MS;
/**
 * A heartbeat on the wire: the Runner sends `HEARTBEAT_PING` as a text message, and the hub answers
 * `HEARTBEAT_PONG`; on Workers the runtime answers without waking the hub. Neither is a JSON-RPC
 * message, so both are answered before the protocol sees a message.
 */
export const HEARTBEAT_PING = "ping";
export const HEARTBEAT_PONG = "pong";
