import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import canonicalize from "canonicalize";
import {
  type BatchSecrets,
  type Artifact,
  type BlockedBy,
  type ToolCalls,
  JobPruned,
  ControlRefused,
  FINAL_JOB_STATUSES,
  KEY_SUBMITTER,
  MEMBER_SUBMITTER,
  NotFound,
  type Job,
  type JobEvent,
  type JobEventOrder,
  type JobCounts,
  type JobEventsPage,
  type JobsPage,
  type JobRunner,
  type JobUsage,
  type JobUsageEntry,
  USAGE_COST_COUNTERS,
  USAGE_TOKEN_COUNTERS,
  type JobLimits,
  type Labels,
  type StatusUnknownReason,
  jobEventSchema,
  submitterSchema,
} from "contract";
import { Array, Duration, Effect, Order, Record, String, Struct } from "effect";
import { compileSchema, isJsonError } from "json-schema-library";
import {
  type AliasableExpression,
  type Expression,
  type ExpressionBuilder,
  expressionBuilder,
  type Kysely,
  type Nullable,
  type QueryCreator,
  type SelectQueryBuilder,
  type SqlBool,
  sql,
  type Transaction,
} from "kysely";
import { jsonArrayFrom, jsonBuildObject, jsonObjectFrom } from "kysely/helpers/postgres";
import * as z from "zod/mini";

import { archiveEach } from "./archive.ts";
import { artifactsOf } from "./artifacts.ts";
import type { Caller } from "./auth/auth.ts";
import { archiveUploadOf, deleteUnusedBlobs, readUploadText } from "./blobs.ts";
import { Db, DB_SCHEMA, greatest, plusDuration } from "./db/database.ts";
import {
  type ApikeyId,
  type BatchRow,
  type BatchUid,
  type Database,
  type EventId,
  type JobId,
  type JobProgressRow,
  type JobFailureReason,
  type JobDeletionRow,
  type JobRow,
  type JobStatus,
  type JobUpdate,
  type NewJob,
  type RunnerId,
  type UsageRecordId,
  type UserId,
} from "./db/types.ts";
import { FileStore } from "./file-store.ts";
import { lockJobBlobs } from "./input-files.ts";
import { modelUnavailable } from "./models.ts";
import { connectedOf, GONE_AFTER_MS } from "./runners.ts";
import { secretMissing, secretsUnsupported } from "./secrets.ts";
import { JobDataRetention } from "./settings.ts";
import { budgetLeft, exceedsLimitLeft } from "./spend-limit.ts";

/** The statuses a job ends in (`FINAL_JOB_STATUSES`), as the hub's database types them. */
export const FINAL_STATUSES: JobStatus[] = [...FINAL_JOB_STATUSES];

/** The statuses of a job a Runner may be running or about to run, which a control waits for. */
export const QUEUED_OR_RUNNING = ["queued", "running"] as const satisfies readonly JobStatus[];

/** About how many bytes of events, as JSON Lines, one page of a job's events holds. */
const MAX_PAGE_BYTES = 1024 * 1024;

/** The columns a submitter is read from, on a Batch, a job or a Usage record. */
export const SUBMITTER_COLUMNS = ["submitterKind", "submitterId", "submitterName"] as const;

/**
 * What a job's Usage record copies from the job's row at its end, beside the job's ID.
 * `startedAt` is the job's first start, kept so a deleted job still shows its lifecycle times.
 * Usage counts what the job used since its previous end, which can include several runs.
 */
export const USAGE_COPIED_COLUMNS = [
  "organizationId",
  "batchUid",
  "labels",
  "status",
  "failureReason",
  "runnerId",
  ...SUBMITTER_COLUMNS,
  "createdAt",
  "startedAt",
  "endedAt",
] as const;

/** What the hub reports of a job, from its own row and from its progress row. */
const JOB_COLUMNS = [
  "id",
  "status",
  "createdAt",
  "startedAt",
  "endedAt",
  "runTimeoutSeconds",
  "modelBudgetUsd",
  "output",
  "failureReason",
  "failureMessage",
  "pendingControl",
  "pendingControlRequestedAt",
  "prunedAt",
  "customId",
  "labels",
  ...SUBMITTER_COLUMNS,
] as const;
const PROGRESS_COLUMNS = [
  "totalTokens",
  "costUsd",
  "toolCalls",
  "activity",
  "lastReportedAt",
] as const;

type SelectedJob = Pick<JobRow, (typeof JOB_COLUMNS)[number]> &
  Pick<JobProgressRow, (typeof PROGRESS_COLUMNS)[number]> & {
    batchId: string;
    blockedBy: BlockedBy | null;
    statusUnknown: StatusUnknownOfJob | null;
    runner: RunnerOfJob | null;
    artifacts: Artifact[] | null;
    resumableUntil: Date | null;
    pruneAfter: Date | null;
  };

/**
 * A job as the API reports it: its output only once it has succeeded and its failure once it has
 * failed, its activity only while it runs, and a control only while it waits for the job's Runner.
 * The report of a run's start carries its first activity, so a job running again never shows the
 * last run's.
 */
function toApiJob(job: SelectedJob) {
  const {
    status,
    output,
    failureReason,
    failureMessage,
    totalTokens,
    costUsd,
    activity,
    pendingControl,
    pendingControlRequestedAt,
    blockedBy,
    statusUnknown,
    runner,
    submitterKind,
    submitterId,
    submitterName,
    artifacts,
    resumableUntil,
    pruneAfter,
    prunedAt,
    ...rest
  } = job;
  const summary = {
    usage: { totalTokens, cost: { totalUsd: costUsd } },
    submitter: apiSubmitterOf({ submitterKind, submitterId, submitterName }),
    ...(runner === null ? {} : { runner: { ...runner, lastSeenAt: new Date(runner.lastSeenAt) } }),
    ...(statusUnknown === null
      ? {}
      : {
          statusUnknown: {
            reason: statusUnknown.reason,
            since: new Date(statusUnknown.since),
          },
        }),
    ...(job.status === "running" && activity !== null ? { activity } : {}),
    // The migration keeps the two set together.
    ...(pendingControl !== null && pendingControlRequestedAt !== null
      ? { pendingControl: { type: pendingControl, requestedAt: pendingControlRequestedAt } }
      : {}),
    ...(blockedBy === null ? {} : { blockedBy }),
    ...(resumableUntil === null ? {} : { resumableUntil }),
    ...(pruneAfter === null ? {} : { pruneAfter }),
    ...(prunedAt === null ? {} : { prunedAt }),
  };
  return withOutcome(
    { ...rest, ...summary },
    {
      status,
      output,
      // No artifacts would say the job left none.
      artifacts: prunedAt === null ? (artifacts ?? undefined) : undefined,
      failureReason,
      failureMessage,
    },
  );
}

/** Whether any job of the Batch `batchUid`'s Canary is unfinished. */
export function hasUnfinishedCanary(batchUid: Expression<BatchUid>) {
  const eb = expressionBuilder<Database>();
  return eb.exists(
    eb
      .selectFrom("job as canary")
      .select("canary.id")
      .whereRef("canary.batchUid", "=", batchUid)
      .where("canary.inCanary", "=", true)
      .where("canary.status", "in", UNFINISHED),
  );
}

interface JobForBlock {
  status: Expression<JobRow["status"]>;
  placedAt: Expression<JobRow["placedAt"]>;
  inCanary: Expression<JobRow["inCanary"]>;
}

interface BatchForBlock {
  pausedBy: Expression<BatchRow["pausedBy"]>;
  unfinishedCanary: Expression<SqlBool>;
}

/** Whether a job is outside its Batch's still unfinished Canary. */
export function isOutsideUnfinishedCanary(
  inCanary: Expression<JobRow["inCanary"]>,
  unfinishedCanary: Expression<SqlBool>,
) {
  const eb = expressionBuilder();
  return eb.and([eb(inCanary, "=", false), unfinishedCanary]);
}

/**
 * What of its Batch blocks the job, or null, from its status, placement and Canary membership, its Batch's
 * pause and whether its Canary is unfinished. Only a queued job not yet sent is blocked, by its
 * Batch's pause, a caller's or the breaker's, or, outside its Batch's Canary, by the Canary while
 * any of its jobs is unfinished. Derived whenever it is read, from the Batch, so pausing or resuming
 * a Batch is one write. Placement and the Batch list's Canary count restate the rule in forms their
 * indexes serve; a Batch read counts jobs waiting for a Canary with this expression.
 */
export function blockedByFrom(job: JobForBlock, batch: BatchForBlock) {
  const eb = expressionBuilder();
  return eb
    .case()
    .when(eb.or([eb(job.status, "!=", "queued"), eb(job.placedAt, "is not", null)]))
    .then(eb.lit(null))
    .else(
      // A job read looks up the pause in its Batch. A simple CASE looks it up once.
      eb
        .case(batch.pausedBy)
        .when("caller")
        .then(eb.val<BlockedBy>("batchPausedByCaller"))
        .when("breaker")
        .then(eb.val<BlockedBy>("batchPausedByBreaker"))
        .else(
          eb
            .case()
            .when(isOutsideUnfinishedCanary(job.inCanary, batch.unfinishedCanary))
            .then(eb.val<BlockedBy>("batchCanary"))
            .else(eb.lit(null))
            .end(),
        )
        .end(),
    )
    .end();
}

/**
 * What blocks a single job at `now`, looking up its Batch: what `blockedByFrom` says, the monthly
 * spend limit when it leaves less than the job may still cost, its model when no connected Runner
 * that may take the job offers it (`modelUnavailable`), or its Batch's Secrets when one is deleted or
 * none of those Runners can give them. The lookups of the Runners come last, as those with the most
 * to read, so a job another reason blocks is spared them.
 */
export function blockedByOf(
  job: JobForBlock & {
    batchUid: Expression<BatchUid>;
    runnerId: Expression<JobRow["runnerId"]>;
    modelBudgetUsd: Expression<JobRow["modelBudgetUsd"]>;
    costUsd: Expression<JobProgressRow["costUsd"]>;
  },
  now: Date,
) {
  const eb = expressionBuilder<Database>();
  const isUnsent = eb.and([eb(job.status, "=", "queued"), eb(job.placedAt, "is", null)]);
  const byBatch = blockedByFrom(job, {
    pausedBy: eb
      .selectFrom("batch as b")
      .select("b.pausedBy")
      .whereRef("b.uid", "=", job.batchUid)
      .$asScalar(),
    unfinishedCanary: hasUnfinishedCanary(job.batchUid),
  });
  const byLimit = eb
    .case()
    .when(eb.and([isUnsent, exceedsLimitLeft(budgetLeft(job.modelBudgetUsd, job.costUsd))]))
    .then(eb.val<BlockedBy>("spendLimit"))
    .else(eb.lit(null))
    .end();
  const byModel = eb
    .case()
    .when(eb.and([isUnsent, modelUnavailable(job, now)]))
    .then(eb.val<BlockedBy>("modelUnavailable"))
    .else(eb.lit(null))
    .end();
  // One lookup of the Batch for both, and none of the Runners for a Batch without Secrets.
  const bySecrets = eb
    .case()
    .when(isUnsent)
    .then(
      eb
        .selectFrom("batch as b")
        .select((batch) =>
          batch
            .case()
            .when(secretMissing(batch.ref("b.secrets")))
            .then(batch.val<BlockedBy>("secretMissing"))
            .when(secretsUnsupported(job, now))
            .then(batch.val<BlockedBy>("secretsUnsupported"))
            .else(batch.lit(null))
            .end()
            .as("blockedBy"),
        )
        .whereRef("b.uid", "=", job.batchUid)
        .where("b.secrets", "!=", sql<BatchSecrets>`'{}'`)
        .$asScalar(),
    )
    .else(eb.lit(null))
    .end();
  return eb.fn.coalesce(byBatch, byLimit, byModel, bySecrets);
}

/** A job's Runner as a job read gives it: inside JSON, pg gives `lastSeenAt` as an ISO string. */
type RunnerOfJob = Omit<JobRunner, "lastSeenAt"> & { lastSeenAt: string };

/**
 * The job's Runner `runnerId` as it is at `now` (`Job["runner"]`), or null before the job is first
 * sent and once that Runner is removed.
 */
export function runnerOf(runnerId: Expression<RunnerId | null>, now: Date) {
  const eb = expressionBuilder<Database>();
  return jsonObjectFrom(
    eb
      .selectFrom("runner as jobRunner")
      .select((select) => [
        "jobRunner.id",
        "jobRunner.name",
        "jobRunner.lastSeenAt",
        connectedOf(select.ref("jobRunner.lastSeenAt"), now).as("connected"),
      ])
      .where((where) => where("jobRunner.id", "=", runnerId)),
  );
}

/** What `statusUnknownOf` and `isStatusUnknown` read of a job. */
interface StatusUnknownInput {
  status: Expression<JobRow["status"]>;
  placedAt: Expression<JobRow["placedAt"]>;
  runnerId: Expression<JobRow["runnerId"]>;
  lastReportedAt: Expression<JobProgressRow["lastReportedAt"]>;
}

/**
 * The rule `statusUnknownOf` explains and `isStatusUnknown` tests. Only a job sent to a Runner and
 * not yet ended or paused waits on that Runner's reports (`waits`). Its status is unknown once its
 * current run's last report, or the run's placement before the first, is older than
 * `GONE_AFTER_MS` (`unheard`). Its Runner's time only says why: not connected (`connectedOf`) is
 * `runnerDisconnected`, otherwise `notReported`, as when the job's journal cannot be read. The
 * job's own time decides, as each report of it and its placement is contact from its Runner, so
 * the Runner's recorded time is never the later evidence, only one that went unwritten for up to
 * `SEEN_WRITE_INTERVAL_MS`; and as only a report of the job changes it, which ends the unknown
 * period, a Runner that reconnects without reporting the job changes only the reason. Worked out
 * where it is read, so no disconnection is recorded and nothing must clear it.
 */
function statusUnknownRule(job: StatusUnknownInput, now: Date) {
  const eb = expressionBuilder<Database>();
  const runnerLastSeen = eb
    .selectFrom("runner as silentRunner")
    .select("silentRunner.lastSeenAt")
    .where((where) => where("silentRunner.id", "=", job.runnerId))
    .$asScalar()
    // A removed Runner's job has ended.
    .$notNull();
  // The later of the two, `greatest` skipping a null: right also for a run placed again without a
  // resume, which would keep its last run's time.
  const jobLastHeard = greatest(job.lastReportedAt, job.placedAt);
  return {
    jobLastHeard,
    // The partial index job_placed_queued_running_id_idx has this predicate; change both together.
    waits: eb.and([eb(job.status, "in", QUEUED_OR_RUNNING), eb(job.placedAt, "is not", null)]),
    unheard: eb(jobLastHeard, "<=", eb.val(new Date(now.getTime() - GONE_AFTER_MS))),
    runnerDisconnected: eb.not(connectedOf(runnerLastSeen, now)),
  };
}

/**
 * Whether the hub cannot confirm the job's status at `now` (`statusUnknownRule`), for a filter or a
 * count, which need not build what `statusUnknownOf` explains.
 */
export function isStatusUnknown(job: StatusUnknownInput, now: Date): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  const rule = statusUnknownRule(job, now);
  return eb.and([rule.waits, rule.unheard]);
}

/**
 * Why the hub cannot confirm the job's status at `now` (`statusUnknownRule`), and since when, or
 * null when it can (`Job["statusUnknown"]`). It began `GONE_AFTER_MS` after the job was last heard
 * of, the moment it first showed on any read, and keeps that while it lasts, whatever its reason.
 * A report's time is taken before its write, so one whose write commits `GONE_AFTER_MS` or more
 * later moves it without ending it.
 */
export function statusUnknownOf(
  job: StatusUnknownInput,
  now: Date,
): AliasableExpression<StatusUnknownOfJob | null> {
  const eb = expressionBuilder<Database>();
  const rule = statusUnknownRule(job, now);
  // Read only where `waits` holds, which needs a placement, so the job has been heard of.
  const since = plusDuration(rule.jobLastHeard, Duration.millis(GONE_AFTER_MS)).$notNull();
  const unknown = (reason: StatusUnknownReason) =>
    jsonBuildObject({
      // Typed, as `json_build_object` takes any type and so cannot infer a parameter's.
      reason: eb.cast<StatusUnknownReason>(eb.val(reason), "text"),
      since,
    });
  return eb
    .case()
    .when(eb.not(eb.and([rule.waits, rule.unheard])))
    .then(eb.lit(null))
    .when(rule.runnerDisconnected)
    .then(unknown("runnerDisconnected"))
    .else(unknown("notReported"))
    .end();
}

/** `Job["statusUnknown"]` as SQL builds it, its time a JSON string. */
type StatusUnknownOfJob = { reason: StatusUnknownReason; since: string };

/** The ID the API shows of the Batch whose row is `batchUid`, a job's Batch's (ADR 0036). */
export function batchIdOf(batchUid: Expression<BatchUid>): AliasableExpression<string> {
  const eb = expressionBuilder<Database>();
  return eb
    .selectFrom("batch as ofJob")
    .select("ofJob.id")
    .whereRef("ofJob.uid", "=", batchUid)
    .$asScalar()
    .$notNull();
}

/**
 * When the hub recorded the latest end of the job `jobId`, in its latest Usage record: the job's own
 * `endedAt` is its Runner's clock and can arrive days late.
 */
function endRecordedAtOf(jobId: Expression<JobId>) {
  return expressionBuilder<Database>()
    .selectFrom("usageRecord as end")
    .select("end.recordedAt")
    .whereRef("end.jobId", "=", jobId)
    .orderBy("end.id", "desc")
    .limit(1)
    .$asScalar();
}

/**
 * From when the hub prunes an ended job, by the sweep after it, or null when the job has not ended, is
 * pruned, or never will be, as `retention` says of the hub.
 */
function pruneAfterOf(
  job: {
    [Column in "id" | "status" | "prunedAt"]: Expression<JobRow[Column]>;
  },
  retention: Duration.Duration | null,
) {
  const eb = expressionBuilder<Database>();
  if (!retention) return eb.cast<Date | null>(eb.val(null), "timestamptz");
  return eb
    .case()
    .when(eb.and([eb(job.status, "in", FINAL_STATUSES), eb(job.prunedAt, "is", null)]))
    .then(plusDuration(endRecordedAtOf(job.id), retention))
    .end();
}

/**
 * How long a failed or cancelled job can be resumed. Meanwhile its Runner keeps its files, which
 * nothing else bounds: a week covers a weekend and the days to notice, and is how long an unused
 * upload is held too. The least `JOB_DATA_RETENTION_DAYS` must stay above it.
 */
const RESUMABLE_FOR = Duration.days(7);

/**
 * Until when an ended job can be resumed, at `now`, or null when it cannot: once it succeeded, when
 * it never started, when its Batch is cancelled or its Runner removed, and once `RESUMABLE_FOR` has
 * passed since its latest end or its Runner was asked to remove its files.
 */
function resumableUntilOf(
  job: {
    [
      Column in "id" | "status" | "startedAt" | "runnerId" | "runnerFilesStatus" | "batchUid"
    ]: Expression<JobRow[Column]>;
  },
  now: Date,
) {
  const eb = expressionBuilder<Database>();
  const until = plusDuration(endRecordedAtOf(job.id), RESUMABLE_FOR);
  return eb
    .case()
    .when(
      eb.and([
        eb(job.status, "in", ["failed", "cancelled"]),
        eb(job.startedAt, "is not", null),
        eb(job.runnerFilesStatus, "is", null),
        eb.exists(
          eb.selectFrom("runner").select("runner.id").whereRef("runner.id", "=", job.runnerId),
        ),
        eb.exists(
          eb
            .selectFrom("batch")
            .select("batch.uid")
            .whereRef("batch.uid", "=", job.batchUid)
            .where("batch.cancelledAt", "is", null),
        ),
        eb(until, ">", eb.val(now)),
      ]),
    )
    .then(until)
    .end();
}

/** The statuses of a job that has not ended. */
export const UNFINISHED = ["queued", "running", "paused"] as const satisfies readonly JobStatus[];

function selectJobs(db: Kysely<Database>, retention: Duration.Duration | null, now = new Date()) {
  return db
    .selectFrom("job as j")
    .innerJoin("jobProgress as p", "p.jobId", "j.id")
    .select((eb) => [
      ...JOB_COLUMNS.map((column) => `j.${column}` as const),
      ...PROGRESS_COLUMNS.map((column) => `p.${column}` as const),
      blockedByOf(
        {
          status: eb.ref("j.status"),
          placedAt: eb.ref("j.placedAt"),
          batchUid: eb.ref("j.batchUid"),
          runnerId: eb.ref("j.runnerId"),
          inCanary: eb.ref("j.inCanary"),
          modelBudgetUsd: eb.ref("j.modelBudgetUsd"),
          costUsd: eb.ref("p.costUsd"),
        },
        now,
      ).as("blockedBy"),
      batchIdOf(eb.ref("j.batchUid")).as("batchId"),
      runnerOf(eb.ref("j.runnerId"), now).as("runner"),
      artifactsOf(eb.ref("j.id"), eb.ref("j.status")).as("artifacts"),
      resumableUntilOf(resumableJobOf(eb), now).as("resumableUntil"),
      pruneAfterOf(endedJobOf(eb), retention).as("pruneAfter"),
      statusUnknownOf(
        {
          status: eb.ref("j.status"),
          placedAt: eb.ref("j.placedAt"),
          runnerId: eb.ref("j.runnerId"),
          lastReportedAt: eb.ref("p.lastReportedAt"),
        },
        now,
      ).as("statusUnknown"),
    ]);
}

/** What `pruneAfterOf` reads of the job `j`. */
function endedJobOf(eb: ExpressionBuilder<Database & { j: JobRow }, "j">) {
  return {
    id: eb.ref("j.id"),
    status: eb.ref("j.status"),
    prunedAt: eb.ref("j.prunedAt"),
  };
}

/** What `resumableUntilOf` reads of the job `j`. */
function resumableJobOf(eb: ExpressionBuilder<Database & { j: JobRow }, "j">) {
  return {
    id: eb.ref("j.id"),
    status: eb.ref("j.status"),
    startedAt: eb.ref("j.startedAt"),
    runnerId: eb.ref("j.runnerId"),
    runnerFilesStatus: eb.ref("j.runnerFilesStatus"),
    batchUid: eb.ref("j.batchUid"),
  };
}

/** The job `id`, read whole. */
function jobById(db: Kysely<Database>, retention: Duration.Duration | null, id: JobId, now: Date) {
  return selectJobs(db, retention, now).where("j.id", "=", id);
}

/** What every job reports whatever its status. */
type JobBase = Omit<Job, "status" | "output" | "artifacts" | "failure">;

/**
 * `job` with its status and what the status carries: a succeeded job's output and artifacts, where
 * it has them, and a failed job's failure, with its message where the cause gave one.
 */
function withOutcome<T extends JobBase>(
  job: T,
  outcome: {
    status: JobStatus;
    output?: JobRow["output"];
    artifacts?: Artifact[];
    failureReason: JobFailureReason | null;
    failureMessage: string | null;
  },
): T & Job {
  const { status, output, artifacts, failureReason, failureMessage } = outcome;
  switch (status) {
    case "succeeded":
      return {
        ...job,
        status,
        ...(output === undefined ? {} : { output }),
        ...(artifacts === undefined
          ? {}
          : { artifacts: Array.sortWith(artifacts, ({ path }) => path, Order.String) }),
      };
    case "failed":
      // The migration keeps a reason on every failed job.
      if (failureReason === null) throw new Error(`The failed job ${job.id} has no failure reason`);
      return {
        ...job,
        status,
        failure: {
          reason: failureReason,
          ...(failureMessage === null ? {} : { message: failureMessage }),
        },
      };
    default:
      return { ...job, status };
  }
}

/**
 * What is wrong with an Output contract's schema, as messages: text that is not Unicode, then
 * json-schema-library's own checks of the schema, then the hub's rules for an output.
 */
export function outputContractProblems(schema: Record.ReadonlyRecord<string, unknown>): string[] {
  // Canonical JSON rejects lone surrogates. Every NUL in a key or value serializes as
  // \u0000. Discard escaped backslashes first so a literal six-character escape stays valid.
  try {
    if (canonicalize(schema)?.replaceAll("\\\\", "").includes("\\u0000")) {
      return ["The schema's text must not contain NUL"];
    }
  } catch {
    return ["The schema's text must be Unicode text, without lone surrogates"];
  }
  const root = compileSchema(schema);
  if (root.schemaErrors?.length) return root.schemaErrors.map((error) => error.message);
  const problems: string[] = [];
  // `submit_output` takes one value (ADR 0009), so a list of outputs is one job per item.
  if ([schema.type].flat().includes("array")) {
    problems.push("The schema must describe a single value, not a list");
  }
  // The hub adds no remote schemas, so a reference it cannot resolve points outside the schema. The
  // library checks only references into `$defs` itself; `resolveRef` is what validation follows, and
  // returns an error for any other, though its type leaves the error out.
  for (const node of root.toSchemaNodes()) {
    if (node.schema.$ref === undefined && node.schema.$dynamicRef === undefined) continue;
    const target: unknown = node.resolveRef();
    if (target == null || isJsonError(target)) {
      problems.push(`The reference at ${node.schemaLocation} must point within the schema`);
    }
  }
  return problems;
}

/** The limits a submission or a resume gives a job, each one optional. */
export type GivenLimits = Pick<JobUpdate, "runTimeoutSeconds" | "modelBudgetUsd">;

/**
 * What `given` asks above the hub's maximums, as problems with the input fields they name,
 * which the API refuses as it refuses any invalid input.
 */
export function limitProblems(given: GivenLimits, settings: JobLimits) {
  const problems: { message: string; path: (string | number)[] }[] = [];
  for (const field of Struct.keys(settings)) {
    const value = given[field];
    const { max } = settings[field];
    if (value !== undefined && value > max) {
      problems.push({ message: `Must be at most ${max}, the hub's maximum`, path: [field] });
    }
  }
  return problems;
}

/**
 * Who submitted a Batch or a job, copied as it was then: the API key it was sent with or the
 * member whose session sent it.
 */
export type Submitter =
  | { kind: typeof KEY_SUBMITTER; id: ApikeyId; name: string | null }
  | { kind: typeof MEMBER_SUBMITTER; id: UserId; name: string };

/**
 * Who submits with a call `caller` made, as Better Auth verified it: the key or the member. A call
 * open to anyone submits nothing, so a submission made by anyone is a hub defect.
 */
export function submitterOf(caller: Caller): Effect.Effect<Submitter> {
  if (caller.kind === "key") {
    const { key } = caller;
    return Effect.succeed({
      kind: KEY_SUBMITTER,
      id: key.id,
      name: key.name,
    });
  }
  if (caller.kind === "member") {
    return Effect.succeed({
      kind: MEMBER_SUBMITTER,
      id: caller.member.id,
      name: caller.member.name,
    });
  }
  return Effect.die(new Error("A submission was made by anyone, which no call allows"));
}

/** The columns that record `submitter` on a Batch, a job or a Usage record. */
export function submitterColumns(
  submitter: Submitter,
): Pick<NewJob, (typeof SUBMITTER_COLUMNS)[number]> {
  return {
    submitterKind: submitter.kind,
    submitterId: submitter.id,
    submitterName: submitter.name,
  };
}

/** The submitter `row`'s columns record, as the API shows it. */
export function apiSubmitterOf(row: Pick<JobRow, (typeof SUBMITTER_COLUMNS)[number]>) {
  // The row type allows null for either kind, but only an API key's name may be null.
  return z.parse(submitterSchema, {
    kind: row.submitterKind,
    id: row.submitterId,
    name: row.submitterName,
  });
}

/**
 * The `content` of a job or a Batch, without the ID that names it, as the hex SHA-256 of its
 * RFC 8785 canonical JSON: the same content always hashes the same, however its JSON was written.
 */
export function contentHashOf(content: object) {
  // Canonical JSON, like JSON, leaves out properties whose value is `undefined`, so a key set to
  // `undefined` is left out.
  const canonical = canonicalize(content);
  return createHash("sha256")
    .update(canonical ?? "")
    .digest("hex");
}

/** The job `jobId`, or a 404 error. */
export function getJob(jobId: JobId) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const retention = yield* JobDataRetention;
    const job = yield* database.query((db) =>
      jobById(db, retention, jobId, new Date()).executeTakeFirst(),
    );
    if (job) return toApiJob(job);
    const deleted = yield* database.query((db) => readDeletedJob(db, jobId));
    if (!deleted) return yield* Effect.fail(new NotFound());
    return deleted;
  });
}

/** A control a caller asks of a job. */
export type Control = "pause" | "resume" | "cancel";

/**
 * What a control is decided on: the job's status, where it runs, the control waiting, and whether
 * its Runner still exists, since a removed Runner's host is beyond the hub's reach.
 */
type ControlledJob = Pick<
  JobRow,
  "status" | "runnerId" | "placedAt" | "startedAt" | "pendingControl"
> &
  Pick<JobProgressRow, "costUsd"> & {
    runnerExists: boolean;
    budgetLeft: boolean;
    givenLimitsHold: boolean;
    /** Whether its Batch is cancelled, which is final. */
    batchCancelled: boolean;
    /** Until when it can be resumed, if it ended (`resumableUntilOf`). */
    resumableUntil: Date | null;
  };

/**
 * What a control does to a job as it is: nothing, a refusal saying why, or a change, with the
 * Runners to tell to sync now: the job's own, or every live one for a job any Runner may take.
 */
type Decision =
  | { kind: "unchanged" }
  | { kind: "refused"; why: string }
  | { kind: "changed"; set: JobUpdate; hint?: RunnerId | "live" };

const unchanged: Decision = { kind: "unchanged" };
const refused = (why: string): Decision => ({ kind: "refused", why });

/**
 * What `control` does to `job` at `now`: a control is a no-op when what it asks
 * for already holds, and refused when it cannot hold; otherwise the hub applies it where no Runner
 * can be running the job, and it waits for the job's Runner where one may be. A resume that changes
 * the job gives it the limits in `given`, and is refused when its model budget would not be
 * above what its model calls have cost, as for a job a spent budget stopped; one that gives other
 * limits than its own to a job it does not change is refused, as that job's run keeps its own.
 */
function decide(control: Control, job: ControlledJob, now: Date, given: GivenLimits): Decision {
  const waiting = job.pendingControl;
  const ended = {
    failureReason: null,
    failureMessage: null,
    pendingControl: null,
    pendingControlRequestedAt: null,
  };
  // The job's Runner, told to sync now when a control waits for it or the job resumes there.
  const toItsRunner = job.runnerId === null ? {} : { hint: job.runnerId };
  // A resume that changes the job gives it the limits it names, and is refused where its model
  // budget, the one it names or its own, would leave nothing to spend.
  const resumeIfBudgetLeft = (set: JobUpdate, hint?: RunnerId | "live"): Decision =>
    // A Batch's cancel is final: a job resumed would run in a Batch that takes no jobs, and, while
    // the cancel waits, under a cancel that is never to stop it. A cancelled job does not record who
    // cancelled it, so the job a person cancelled cannot be told from one its Batch's cancel ended.
    job.batchCancelled
      ? refused("The job's Batch is cancelled")
      : job.budgetLeft
        ? { kind: "changed", set: { ...set, ...given }, ...(hint === undefined ? {} : { hint }) }
        : refused(
            `The job's model calls have cost $${job.costUsd}, so it resumes only with a modelBudgetUsd above that`,
          );
  // A resumed job that started carries on from its journal, which only its Runner holds, as a new
  // run there (ADR 0026), sent when that Runner next syncs; one that never started has
  // no work to carry on.
  const resumeOnItsRunner: Decision = !job.runnerExists
    ? refused("The job's Runner was removed, so the work its host holds cannot be carried on")
    : resumeIfBudgetLeft(
        {
          status: "queued",
          // A resume starts a new run. A pause is often the last thing that happens to a job, so it
          // aborts the step in flight and records what it cut off, rather than leaving it pending,
          // which would keep that step's answer and cost out of a job never resumed for good
          // (ADR 0028); a resume then answers a new input, the note, and the paused run's late
          // reports must not touch it.
          runId: crypto.randomUUID(),
          placedAt: null,
          endedAt: null,
          output: null,
          failureReason: null,
          failureMessage: null,
        },
        job.runnerId ?? undefined,
      );
  switch (job.status) {
    case "queued":
    case "running": {
      // A queued job not yet sent to a Runner, new or resumed: no Runner can be running it.
      const unsent = job.status === "queued" && job.placedAt === null;
      if (control === "resume") {
        if (waiting === "pause") {
          return refused("The job's pause has not yet been confirmed by its Runner");
        }
        if (waiting === "cancel") return refused("The job's cancel is waiting for its Runner");
        // Its run has its limits; they change only when a resume starts a new one. A resume
        // naming the ones it has changes nothing, as when it repeats one that queued the job.
        if (!job.givenLimitsHold) {
          return refused("The job is queued or running, so a resume cannot change its limits");
        }
        return unchanged;
      }
      if (control === "pause") {
        if (waiting === "cancel") return refused("A pause cannot undo the job's waiting cancel");
        if (unsent) return { kind: "changed", set: { status: "paused" } };
        if (waiting === "pause") return unchanged;
        return {
          kind: "changed",
          set: { pendingControl: "pause", pendingControlRequestedAt: now },
          ...toItsRunner,
        };
      }
      if (unsent) return { kind: "changed", set: { status: "cancelled", endedAt: now, ...ended } };
      if (waiting === "cancel") return unchanged;
      // A cancel replaces a waiting pause.
      return {
        kind: "changed",
        set: { pendingControl: "cancel", pendingControlRequestedAt: now },
        ...toItsRunner,
      };
    }
    case "paused":
      if (control === "pause") return unchanged;
      // Nothing of a paused job runs, so the hub ends it itself.
      if (control === "cancel") {
        return { kind: "changed", set: { status: "cancelled", endedAt: now, ...ended } };
      }
      // A job held before it started has no journal, so any Runner may start it.
      if (job.startedAt === null) {
        return resumeIfBudgetLeft(
          { status: "queued", failureReason: null, failureMessage: null },
          "live",
        );
      }
      return resumeOnItsRunner;
    case "failed":
    case "cancelled":
      if (control === "cancel") return unchanged;
      if (control === "pause") return refused("The job has ended");
      if (job.startedAt === null || job.runnerId === null) {
        return refused("The job ended before it started, so it has no work to carry on");
      }
      // The reasons `resumeOnItsRunner` gives come first, as they say more.
      if (job.resumableUntil === null && job.runnerExists && !job.batchCancelled) {
        return refused(
          `The job ended more than ${Duration.toDays(RESUMABLE_FOR)} days ago, so its files are removed from its Runner; submit its work as a new job`,
        );
      }
      return resumeOnItsRunner;
  }
  // The job succeeded.
  if (control === "cancel") return unchanged;
  if (control === "pause") return refused("The job has ended");
  return refused("A job that succeeded has no work to carry on");
}

/**
 * Locks, in the transaction `trx`, the Batch of the job `jobId` before the job is locked: a Batch is
 * locked before its jobs wherever both are (ADR 0033). A job's Batch never changes, so it is read
 * without a lock first.
 */
async function lockBatchOfJob(trx: Transaction<Database>, jobId: JobId) {
  await trx
    .selectFrom("batch")
    .select("batch.uid")
    .where("batch.uid", "=", (eb) =>
      eb.selectFrom("job").select("job.batchUid").where("job.id", "=", jobId),
    )
    .forUpdate()
    .execute();
}

/**
 * Applies `control` to the job `jobId`, with the limits `given` for a resume, and returns
 * the job, or fails with a 404 error or, for a control that cannot take effect, a 409 saying why;
 * with the Runners to tell to sync now. The job's row is locked while the control is decided, so
 * placement, the Runner's reports and other controls take it before or after, not between.
 */
export function controlJob(jobId: JobId, control: Control, given: GivenLimits = {}) {
  /** The budget the resume names, as `numeric`, or null. */
  const givenBudget = (eb: ExpressionBuilder<Database, "job">) =>
    eb.cast<number>(eb.val(given.modelBudgetUsd ?? null), "numeric");
  return Effect.gen(function* () {
    const database = yield* Db;
    const retention = yield* JobDataRetention;
    const controlled = yield* database.query((db) =>
      db.transaction().execute(async (trx) => {
        // A resume is decided on its Batch's cancel, which waits for this resume or comes first,
        // and may withdraw the job's failure from its breaker's counts.
        if (control === "resume") await lockBatchOfJob(trx, jobId);
        const job = await trx
          .selectFrom("job")
          .innerJoin("jobProgress", "jobProgress.jobId", "job.id")
          .select((eb) => [
            "job.status",
            "job.startedAt",
            "job.pendingControl",
            "jobProgress.costUsd",
            "job.batchUid",
            "job.runnerId",
            "job.placedAt",
            // The Runner's row is locked, so a removal of the Runner waits for this control and then
            // ends the job a resume queued on it, or comes first, and the resume is refused.
            eb
              .exists(
                eb
                  .selectFrom("runner")
                  .select("runner.id")
                  .whereRef("runner.id", "=", "job.runnerId")
                  .forKeyShare(),
              )
              // pg reads a boolean as one.
              .$castTo<boolean>()
              .as("runnerExists"),
            // Money exactly, as `numeric`: whether the budget the resume names, or else the job's,
            // is above what its model calls have cost, and whether the limits it names are the
            // job's own.
            eb(
              eb.fn.coalesce(givenBudget(eb), "job.modelBudgetUsd"),
              ">",
              eb.ref("jobProgress.costUsd"),
            )
              .$castTo<boolean>()
              .as("budgetLeft"),
            eb
              .and([
                eb(
                  eb.fn.coalesce(
                    eb.cast<number>(eb.val(given.runTimeoutSeconds ?? null), "integer"),
                    "job.runTimeoutSeconds",
                  ),
                  "=",
                  eb.ref("job.runTimeoutSeconds"),
                ),
                eb(
                  eb.fn.coalesce(givenBudget(eb), "job.modelBudgetUsd"),
                  "=",
                  eb.ref("job.modelBudgetUsd"),
                ),
              ])
              .$castTo<boolean>()
              .as("givenLimitsHold"),
            eb
              .exists(
                eb
                  .selectFrom("batch")
                  .select("batch.uid")
                  .whereRef("batch.uid", "=", "job.batchUid")
                  .where("batch.cancelledAt", "is not", null),
              )
              .$castTo<boolean>()
              .as("batchCancelled"),
          ])
          .where("job.id", "=", jobId)
          .forUpdate("job")
          .executeTakeFirst();
        if (!job) return undefined;
        // After the waits for the locks, so that a resume is not decided on a time long gone.
        const now = new Date();
        // A statement of its own: the one that waits for the job's lock would miss the Usage record of
        // an end that came meanwhile, and count from the end before it.
        const shown = await jobById(trx, retention, jobId, now).executeTakeFirstOrThrow();
        const { resumableUntil } = shown;
        const decision = decide(control, { ...job, resumableUntil }, now, given);
        if (decision.kind !== "changed") return { decision, job: toApiJob(shown) };
        // A resume starts a new run, which has not reported yet; a control changes nothing else of
        // the job's progress. Only the new run's reports may write its time, in step with the job's
        // `runId`: a report of the old run already under way, which locks only this row, then
        // does not write the time. A resumed job held before it started keeps its run ID until it is placed,
        // but no Runner holds that run, so none may write until placement gives it a new one.
        if (control === "resume") {
          await trx
            .updateTable("jobProgress")
            .set({ lastReportedAt: null, runId: decision.set.runId ?? null })
            .where("jobId", "=", jobId)
            .execute();
        }
        const changed = await trx
          .updateTable("job")
          .set(decision.set)
          .where("id", "=", jobId)
          .returning("status")
          .executeTakeFirstOrThrow();
        if (FINAL_STATUSES.includes(changed.status)) await recordUsageOfEnd(trx, jobId);
        if (control === "resume" && job.status === "failed") {
          await withdrawCountedFailure(trx, job.batchUid, jobId);
        }
        // The job as the control left it.
        const left = await jobById(trx, retention, jobId, now).executeTakeFirstOrThrow();
        return { decision, job: toApiJob(left) };
      }),
    );
    if (!controlled) {
      // A deleted job still reads while its Runner owes the deletion of its files, and is over: a
      // cancel leaves it as it is, and nothing carries it on.
      const deleted = yield* database.query((db) => readDeletedJob(db, jobId));
      if (!deleted) return yield* Effect.fail(new NotFound());
      if (control === "cancel") return { job: deleted, hint: undefined };
      return yield* Effect.fail(
        new ControlRefused({
          message:
            control === "resume"
              ? "The job is deleted, and its journal is being deleted from its host"
              : "The job is deleted",
        }),
      );
    }
    const { decision, job } = controlled;
    if (decision.kind === "refused") {
      return yield* Effect.fail(new ControlRefused({ message: decision.why }));
    }
    const hint = decision.kind === "changed" ? decision.hint : undefined;
    return { job, hint } satisfies { job: Job; hint?: RunnerId | "live" };
  });
}

/**
 * Withdraws, in the transaction `trx` that resumes the failed job `jobId`, its failure from the
 * breaker's counts of its Batch `batchUid`, locked first, if they counted it: if its failure's Usage
 * record, its latest, came after its Batch's current Canary began. The breaker counts a job once,
 * by its latest end, as a resumed job's next end is evidence about that job, not about the content
 * the jobs share. A failure the breaker did not count, as one before the Canary began, is left.
 * The record's ID orders it against the Canary's start, which the hub records under the Batch's
 * lock; the job's `endedAt` would not, as a Runner's clock gives it.
 */
async function withdrawCountedFailure(
  trx: Transaction<Database>,
  batchUid: BatchUid,
  jobId: JobId,
) {
  await trx
    .updateTable("batch as b")
    .set((eb) => ({
      countedEnds: eb("b.countedEnds", "-", eb.lit(1)),
      countedFailures: eb("b.countedFailures", "-", eb.lit(1)),
    }))
    .where("b.uid", "=", batchUid)
    .where("b.canary", "is not", null)
    .where("b.countedAfterUsageRecordId", "<", (eb) =>
      eb
        .selectFrom("usageRecord")
        .select((max) => max.fn.max<UsageRecordId | null>("id").as("id"))
        .where("jobId", "=", jobId),
    )
    .execute();
}

/** A job's end that gets a Usage record: the job as it ended, and its usage and totals then. */
export type UsageOfEnd = Pick<
  JobRow,
  | (typeof USAGE_COPIED_COLUMNS)[number]
  | "recordedTotalTokens"
  | "recordedCostUsd"
  | "recordedUsage"
  | "recordedToolCalls"
> & {
  jobId: JobId;
  jobUsage: JobUsage;
  jobToolCalls: ToolCalls;
  jobTotalTokens: number;
  jobCostUsd: number;
};

/**
 * One model's or tool's use between a job's previous end and now, from a row of its usage now
 * (`now`) beside the same name's row at its previous end (`before`), either absent: whether any of
 * pi's counters changed, and the entry of their differences, under pi's names. The differences
 * are taken in SQL as the totals are, so the entries of a record written after the migration that
 * added them add up exactly to its `totalTokens` and `costUsd`, except at the first end after it
 * of a job that had a Usage record, where they fall short by the job's use between its previous
 * end and the migration. A name whose counter shrank gets a
 * negative difference rather than none, which would break that sum: pi's totals per name only
 * grow, so it would be pi's fault. A name absent on one side counts as 0 there. A counter absent
 * now from a name present now stays absent from the entry, as `reasoning` is from a provider that
 * reports none, since that is not 0; `totalTokens` and `cost.total` are never absent, so the sum
 * holds. A counter absent before from a name present before counts as 0 there: pi's `addUsage`
 * starts a counter when it is first reported, so its earlier value was 0. A stored counter that is
 * not a number, or a token count that is not a whole number, counts as absent: snapshots stored
 * before the protocol checked the counters may hold anything, and casting one would fail the end.
 */
const usageEntries = (() => {
  const eb = expressionBuilder<
    {
      now: { key: string | null; value: JobUsageEntry | null };
      before: { key: string | null; value: JobUsageEntry | null };
    },
    "now" | "before"
  >();
  // Dollars as `numeric`, and token counts too, rather than `bigint`: a stored whole number may be
  // larger than `bigint` holds, and `numeric` subtracts integers exactly. Nested `CASE`s, as
  // Postgres evaluates a `CASE`'s branches in order but may evaluate either side of an `AND` first.
  const counterOf = (
    counter: Expression<unknown>,
    text: Expression<unknown>,
    whole: boolean,
  ): Expression<number | null> => {
    const value = eb.cast<number>(text, "numeric");
    return eb
      .case()
      .when(eb.fn("jsonb_typeof", [counter]), "=", eb.val("number"))
      .then(
        whole
          ? eb
              .case()
              .when(value, "=", eb.fn<number>("trunc", [value]))
              .then(value)
              .end()
          : value,
      )
      .end();
  };
  const differenceOf = (now: Expression<number | null>, before: Expression<number | null>) =>
    eb
      .case()
      .when("now.value", "is", null)
      .then(eb.neg(before))
      .else(eb(now, "-", eb.fn.coalesce(before, eb.lit(0))))
      .end();
  const fieldsOf = <K extends string>(
    counters: readonly K[],
    sideOf: (from: "now" | "before", counter: K) => Expression<number | null>,
  ) =>
    Object.fromEntries(
      counters.map((counter) => [
        counter,
        differenceOf(sideOf("now", counter), sideOf("before", counter)),
      ]),
    );
  const tokens = fieldsOf(USAGE_TOKEN_COUNTERS, (from, counter) =>
    counterOf(
      eb.ref(`${from}.value`, "->").key(counter),
      eb.ref(`${from}.value`, "->>").key(counter),
      true,
    ),
  );
  const cost = fieldsOf(USAGE_COST_COUNTERS, (from, counter) =>
    counterOf(
      eb.ref(`${from}.value`, "->").key("cost").key(counter),
      eb.ref(`${from}.value`, "->>").key("cost").key(counter),
      false,
    ),
  );
  return {
    changed: eb.or(
      [...Object.values(tokens), ...Object.values(cost)].map((value) => eb(value, "<>", eb.lit(0))),
    ),
    entry: eb.fn<JobUsageEntry>("jsonb_strip_nulls", [
      eb.cast(jsonBuildObject({ ...tokens, cost: jsonBuildObject(cost) }), "jsonb"),
    ]),
  };
})();

/** A tool's calls now beside its calls at a job's previous end, from `jsonb_each_text` rows. */
const toolCallsSinceOf = (() => {
  const eb = expressionBuilder<
    { now: { key: string; value: string }; before: { key: string | null; value: string | null } },
    "now" | "before"
  >();
  return eb(
    eb.cast<number>("now.value", "bigint"),
    "-",
    eb.fn.coalesce(eb.cast<number | null>("before.value", "bigint"), eb.lit(0)),
  );
})();

/**
 * The tool calls `rows` give as `jsonb_each_text` rows, a tool's name and a count, added up by
 * tool name in one map, `{}` when there are none.
 */
export function summedToolCalls<DB, TB extends keyof DB>(
  rows: SelectQueryBuilder<DB, TB, { key: string; value: string }>,
) {
  const eb = expressionBuilder<Database>();
  return eb
    .selectFrom(
      eb
        .selectFrom(rows.as("count"))
        .select((sum) => [
          "count.key",
          sum.cast<number>(sum.fn.sum(sum.cast("count.value", "bigint")), "bigint").as("calls"),
        ])
        .groupBy("count.key")
        .as("tool"),
    )
    .select((agg) =>
      agg.fn
        .coalesce(
          agg.fn<ToolCalls>("jsonb_object_agg", ["tool.key", "tool.calls"]),
          agg.fn<ToolCalls>("jsonb_build_object", []),
        )
        .as("calls"),
    )
    .$asScalar();
}

/**
 * The tool calls of a job's end in `ended` since its previous end: its count less the count its
 * records already hold, by tool name, a name with no new calls left out. Counts only grow, as each
 * report's calls add to them, so every name the recorded count holds is in the job's.
 */
function toolCallsSince(eb: ExpressionBuilder<Database & { e: UsageOfEnd }, "e">) {
  const rowsOf = (calls: "e.jobToolCalls" | "e.recordedToolCalls") =>
    eb.fn<{ key: string; value: string }>("jsonb_each_text", [eb.ref(calls)]);
  return eb
    .selectFrom(rowsOf("e.jobToolCalls").as("now"))
    .leftJoin(rowsOf("e.recordedToolCalls").as("before"), "now.key", "before.key")
    .where(toolCallsSinceOf, "<>", 0)
    .select((calls) =>
      calls.fn
        .coalesce(
          calls.fn<ToolCalls>("jsonb_object_agg", ["now.key", toolCallsSinceOf]),
          calls.fn<ToolCalls>("jsonb_build_object", []),
        )
        .as("toolCalls"),
    )
    .$asScalar()
    .as("toolCalls");
}

/**
 * Inserts the Usage record of each job end in the `ended` table, a `WITH` query of the statement
 * `db` builds: the job as it ended, what it used since its previous end, and its totals now. What
 * it used is its totals less what its records already count (`recordedTotalTokens`,
 * `recordedCostUsd`), its usage by model and by tool less the usage they count (`recordedUsage`),
 * and its tool calls less those they hold (`recordedToolCalls`), as the job's row held them before
 * this end; the statement that ends the job sets them to its totals, its usage and its tool calls,
 * from the same snapshot of its progress as `ended` gives.
 * The ends the hub makes itself and those its Runners report are recorded alike.
 */
export function insertUsageRecords(db: QueryCreator<Database & { ended: UsageOfEnd }>) {
  return db
    .insertInto("usageRecord")
    .columns([
      "jobId",
      ...USAGE_COPIED_COLUMNS,
      "totalTokens",
      "costUsd",
      "usage",
      "toolCalls",
      "jobTotalTokens",
      "jobCostUsd",
    ])
    .expression((eb) =>
      eb.selectFrom("ended as e").select((select) => {
        // Each model's or tool's use since the previous end (`usageEntries`), as `jsonb_each` rows
        // of the job's usage now beside those of its usage at its previous end, matched by name.
        const entriesOf = (map: "models" | "tools") => {
          const rowsOf = (usage: "e.jobUsage" | "e.recordedUsage") =>
            select.fn<{ key: string; value: JobUsageEntry }>("jsonb_each", [
              select.ref(usage, "->").key(map),
            ]);
          return select
            .selectFrom(rowsOf("e.jobUsage").as("now"))
            .fullJoin(rowsOf("e.recordedUsage").as("before"), "now.key", "before.key")
            .where(usageEntries.changed)
            .select((entries) =>
              entries.fn
                .coalesce(
                  entries.fn("jsonb_object_agg", [
                    entries.fn.coalesce("now.key", "before.key"),
                    usageEntries.entry,
                  ]),
                  entries.fn("jsonb_build_object", []),
                )
                .as("entries"),
            );
        };
        return [
          "e.jobId",
          ...USAGE_COPIED_COLUMNS.map((column) => `e.${column}` as const),
          select("e.jobTotalTokens", "-", select.ref("e.recordedTotalTokens")).as("totalTokens"),
          select("e.jobCostUsd", "-", select.ref("e.recordedCostUsd")).as("costUsd"),
          select
            .cast<JobUsage>(
              jsonBuildObject({ models: entriesOf("models"), tools: entriesOf("tools") }),
              "jsonb",
            )
            .as("usage"),
          toolCallsSince(select),
          "e.jobTotalTokens",
          "e.jobCostUsd",
        ];
      }),
    );
}

/**
 * Records the Usage record of the job `jobId`'s end, which the hub has just made itself, in the
 * transaction `trx` that made it, from the job's row and its totals now, which its records then
 * count.
 */
async function recordUsageOfEnd(trx: Transaction<Database>, jobId: JobId) {
  await insertUsageRecords(
    trx
      .with("ended", (qb) =>
        qb
          .selectFrom("job as j")
          .innerJoin("jobProgress as p", "p.jobId", "j.id")
          .select([
            "j.id as jobId",
            ...USAGE_COPIED_COLUMNS.map((column) => `j.${column}` as const),
            "j.recordedTotalTokens",
            "j.recordedCostUsd",
            "j.recordedUsage",
            "p.usage as jobUsage",
            "j.recordedToolCalls",
            "p.toolCalls as jobToolCalls",
            "p.totalTokens as jobTotalTokens",
            "p.costUsd as jobCostUsd",
          ])
          .where("j.id", "=", jobId),
      )
      // Runs whether or not the insert reads it, as Postgres runs every data-modifying `WITH`.
      .with("counted", (qb) =>
        qb
          .updateTable("job as j")
          .from("jobProgress as p")
          .set((eb) => ({
            recordedTotalTokens: eb.ref("p.totalTokens"),
            recordedCostUsd: eb.ref("p.costUsd"),
            recordedUsage: eb.ref("p.usage"),
            recordedToolCalls: eb.ref("p.toolCalls"),
          }))
          .whereRef("p.jobId", "=", "j.id")
          .where("j.id", "=", jobId)
          .returning("j.id"),
      ),
  ).execute();
}

/**
 * Deletes the finished job `jobId` and returns it as it now reads, or fails with a 404 error or,
 * for an unfinished job, a 409; with its Runner to tell to sync now. In one transaction: the job's
 * row goes, and with it its Input files, events and progress, and the blobs of its Input files that
 * nothing else uses, no other job and no upload of them under seven days old; its latest Usage
 * record is marked deleted, as its tombstone; and the deletion of its files from its host is
 * recorded for its Runner, unless no Runner holds any of the job, as when none was sent it, none
 * started it, or its Runner has removed the files already. A repeat while that deletion waits
 * returns the job again, as Kubernetes returns a pod already being deleted; once the deletion is
 * done, the job is not found.
 */
export function deleteJob(jobId: JobId) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const now = new Date();
    const deleted = yield* database.query((db) =>
      db.transaction().execute(async (trx) => {
        const job = await trx
          .selectFrom("job")
          .select((eb) => [
            "job.status",
            "job.runnerId",
            "job.runnerFilesStatus",
            // A removed Runner's host is beyond the hub's reach, so its files are abandoned at once.
            // The Runner's row is locked while the deletion is recorded, so a removal of the
            // Runner sees it and abandons it in turn.
            eb
              .exists(
                eb
                  .selectFrom("runner")
                  .select("runner.id")
                  .whereRef("runner.id", "=", "job.runnerId")
                  .forKeyShare(),
              )
              // pg reads a boolean as one.
              .$castTo<boolean>()
              .as("runnerExists"),
          ])
          .where("job.id", "=", jobId)
          .forUpdate("job")
          .executeTakeFirst();
        if (!job) return { deleted: await readDeletedJob(trx, jobId) };
        if (!FINAL_STATUSES.includes(job.status)) {
          return {
            refused:
              job.status === "paused"
                ? "The job is paused, not finished; cancel it first"
                : "The job is not finished; cancel it first",
          };
        }
        // The Runner that may still hold files of the job, and whether it is to delete them.
        const holderId = job.runnerFilesStatus === "removed" ? null : job.runnerId;
        const deletionOwed = holderId !== null && job.runnerExists;
        // Locked before the job's files go, through which they are found.
        const blobs = await lockJobBlobs(trx, jobId);
        // One statement marks the Usage record deleted, records the deletion the Runner owes with a
        // snapshot of the job from that record, and deletes the job's row.
        const snapshot = await trx
          .with("usage", (qb) =>
            qb
              .updateTable("usageRecord")
              .set(
                holderId === null
                  ? {
                      deletedAt: now,
                      hostDeletionOutcome: "notRequired",
                      hostDeletionOutcomeAt: now,
                    }
                  : deletionOwed
                    ? { deletedAt: now }
                    : {
                        deletedAt: now,
                        hostDeletionOutcome: "abandoned",
                        hostDeletionOutcomeAt: now,
                      },
              )
              // The job's latest record: a job's records follow their IDs.
              .where("id", "=", (eb) =>
                eb
                  .selectFrom("usageRecord")
                  .select((max) => max.fn.max("id").as("id"))
                  .where("jobId", "=", jobId),
              )
              .returning([
                "jobId",
                "status",
                "failureReason",
                "createdAt",
                "startedAt",
                "endedAt",
                "jobTotalTokens as totalTokens",
                "jobCostUsd as costUsd",
                "organizationId",
                "id",
              ]),
          )
          .with("deletion", (qb) =>
            qb
              .insertInto("jobDeletion")
              .columns([
                ...DELETED_JOB_COLUMNS,
                "organizationId",
                "usageRecordId",
                "runnerId",
                "requestedAt",
              ])
              .expression((eb) =>
                eb
                  .selectFrom("usage")
                  .innerJoin("runner", (join) => join.on("runner.id", "=", holderId))
                  .select([
                    ...DELETED_JOB_COLUMNS.map((column) => `usage.${column}` as const),
                    "usage.organizationId",
                    "usage.id as usageRecordId",
                    "runner.id as runnerId",
                    eb.val(now).as("requestedAt"),
                  ]),
              )
              .returning("jobId"),
          )
          .with("gone", (qb) => qb.deleteFrom("job").where("id", "=", jobId).returning("id"))
          .selectFrom("usage")
          .select(DELETED_JOB_COLUMNS)
          // Every end writes a Usage record, so a finished job has one.
          .executeTakeFirstOrThrow();
        await deleteUnusedBlobs(trx, blobs);
        return {
          deleted: toDeletedJob(snapshot, now, deletionOwed ? now : null),
          hint: deletionOwed ? holderId : undefined,
        };
      }),
    );
    if (deleted.refused !== undefined)
      return yield* Effect.fail(new ControlRefused({ message: deleted.refused }));
    if (!deleted.deleted) return yield* Effect.fail(new NotFound());
    return { job: deleted.deleted, hint: deleted.hint };
  });
}

function hourAgo() {
  return new Date(Date.now() - Duration.toMillis(Duration.hours(1)));
}

/**
 * How many jobs one statement of `sweepRunnerFiles` marks: few enough to stay far below Hyperdrive's
 * 60 seconds for a query, and many enough that the first sweep after an upgrade reads the jobs only
 * a few times.
 */
const RUNNER_FILES_SWEEP_BATCH = 10_000;

/**
 * Asks Runners to remove the files of finished jobs that can no longer be resumed
 * (`resumableUntilOf`). A removed Runner can be asked nothing. A job being changed meanwhile is left
 * to the next sweep.
 */
export const sweepRunnerFiles = Db.use((database) =>
  database.query(async (db) => {
    // A job resumed just before its deadline could end again while this statement runs, which would
    // see only its old end. An hour later, no such resume can still be under way.
    const anHourAgo = hourAgo();
    for (;;) {
      const { numUpdatedRows } = await db
        .with("closed", (qb) =>
          qb
            .selectFrom("job as j")
            .select("j.id")
            .where("j.status", "in", FINAL_STATUSES)
            .where("j.runnerFilesStatus", "is", null)
            .where((eb) => eb(resumableUntilOf(resumableJobOf(eb), anHourAgo), "is", null))
            .where((eb) =>
              eb.exists(
                eb
                  .selectFrom("runner")
                  .select("runner.id")
                  .whereRef("runner.id", "=", "j.runnerId"),
              ),
            )
            .limit(RUNNER_FILES_SWEEP_BATCH)
            .forUpdate()
            .skipLocked(),
        )
        .updateTable("job")
        .from("closed")
        .set({ runnerFilesStatus: "removing" })
        .whereRef("job.id", "=", "closed.id")
        .executeTakeFirst();
      if (numUpdatedRows < RUNNER_FILES_SWEEP_BATCH) return;
    }
  }),
);

/**
 * How many jobs one statement of `pruneJobs` takes: each may have hundreds of rows of events,
 * and the statement must stay far below Hyperdrive's 60 seconds for a query.
 */
const PRUNE_BATCH = 1000;

/**
 * Prunes the jobs that are due (`pruneAfterOf`), archived ones too: deletes their input,
 * Input files, events and artifacts. The Blob sweep then deletes the files nothing else uses. The
 * job stays, with its output or failure message, so a repeated submission still finds it. A job
 * being changed meanwhile is left to the next sweep.
 */
export const pruneJobs = Effect.gen(function* () {
  const retention = yield* JobDataRetention;
  if (!retention) return;
  const database = yield* Db;
  yield* database.query(async (db) => {
    const now = new Date();
    const cutoff = new Date(now.getTime() - Duration.toMillis(retention));
    for (;;) {
      const { numUpdatedRows } = await db
        .with("expired", (qb) =>
          qb
            .selectFrom("job")
            .select("job.id")
            .where("job.status", "in", FINAL_STATUSES)
            .where("job.prunedAt", "is", null)
            .where((eb) => eb(endRecordedAtOf(eb.ref("job.id")), "<=", cutoff))
            .limit(PRUNE_BATCH)
            .forUpdate()
            .skipLocked(),
        )
        .with("inputFiles", (qb) =>
          qb
            .deleteFrom("inputFile")
            .using("expired")
            .whereRef("inputFile.jobId", "=", "expired.id"),
        )
        .with("artifacts", (qb) =>
          qb.deleteFrom("artifact").using("expired").whereRef("artifact.jobId", "=", "expired.id"),
        )
        .with("events", (qb) =>
          qb
            .deleteFrom("jobEventChunk")
            .using("expired")
            .whereRef("jobEventChunk.jobId", "=", "expired.id"),
        )
        // What a run was doing when the hub ended its job: nothing shows it any more, and it can
        // hold a provider's error text of any length.
        .with("activities", (qb) =>
          qb
            .updateTable("jobProgress")
            .from("expired")
            .set({ activity: null })
            .whereRef("jobProgress.jobId", "=", "expired.id")
            .where("jobProgress.activity", "is not", null),
        )
        .updateTable("job")
        .from("expired")
        .set({ input: null, archiveSha256: null, prunedAt: now })
        .whereRef("job.id", "=", "expired.id")
        .executeTakeFirst();
      if (numUpdatedRows < PRUNE_BATCH) return;
    }
  });
});

/** What a deleted job reads from: the snapshot the deletion its Runner owes keeps. */
const DELETED_JOB_COLUMNS = [
  "jobId",
  "status",
  "failureReason",
  "createdAt",
  "startedAt",
  "endedAt",
  "totalTokens",
  "costUsd",
] as const;

/**
 * Deletes the Runner `runnerId`'s row and, in the same transaction, ends the work it held: each
 * of its jobs that had not ended ends at once, `cancelled` where a cancel was waiting and otherwise
 * `failed` with the reason `runnerRemoved`, with the Usage record of that end, and each deletion of a
 * deleted job's files it owed is abandoned, on the job's Usage record. A job its Runner reported
 * ending before this keeps its end. Placement, reports and controls lock the Runner's row while
 * they use it, so the delete waits for them, and what follows sees what they did; once it is gone,
 * none of them uses the Runner again. Returns the Runner's key, the jobs it ended, and every job
 * whose files the host may still hold, those whose delete abandoned them included; or nothing when
 * there is no such Runner.
 */
export function deleteRunnerWithItsWork(runnerId: RunnerId) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const now = new Date();
    return yield* database.query((db) =>
      db.transaction().execute(async (trx) => {
        const runner = await trx
          .deleteFrom("runner")
          .where("id", "=", runnerId)
          .returning("keyId")
          .executeTakeFirst();
        if (!runner) return undefined;
        // Its unfinished jobs, locked in the order of their IDs before the statement below ends
        // them, as a Batch's cancel and a report lock jobs.
        await trx
          .selectFrom("job")
          .select("id")
          .where("runnerId", "=", runnerId)
          .where("status", "in", UNFINISHED)
          .orderBy("id")
          .forUpdate()
          .execute();
        const ended = await insertUsageRecords(
          trx
            .with("endedJob", (qb) =>
              qb
                .updateTable("job")
                .from("jobProgress")
                .whereRef("jobProgress.jobId", "=", "job.id")
                .set((eb) => {
                  const cancelWaiting = eb("pendingControl", "=", "cancel");
                  // Cast, since no branch gives the enums' types.
                  const status = (value: JobStatus) =>
                    eb.cast<JobStatus>(eb.val(value), sql.id(DB_SCHEMA, "jobStatus"));
                  return {
                    status: eb
                      .case()
                      .when(cancelWaiting)
                      .then(status("cancelled"))
                      .else(status("failed"))
                      .end(),
                    failureReason: eb
                      .case()
                      .when(cancelWaiting)
                      .then(eb.lit(null))
                      .else(
                        eb.cast<JobFailureReason>(
                          eb.val("runnerRemoved"),
                          sql.id(DB_SCHEMA, "jobFailureReason"),
                        ),
                      )
                      .end(),
                    endedAt: now,
                    pendingControl: null,
                    pendingControlRequestedAt: null,
                    // The end's Usage record, below, counts the job's totals from here on.
                    recordedTotalTokens: eb.ref("jobProgress.totalTokens"),
                    recordedCostUsd: eb.ref("jobProgress.costUsd"),
                    recordedUsage: eb.ref("jobProgress.usage"),
                    recordedToolCalls: eb.ref("jobProgress.toolCalls"),
                  };
                })
                .where("job.runnerId", "=", runnerId)
                .where("job.status", "in", UNFINISHED)
                .returning([
                  "job.id",
                  ...USAGE_COPIED_COLUMNS.map((column) => `job.${column}` as const),
                  "jobProgress.usage as jobUsage",
                  "jobProgress.toolCalls as jobToolCalls",
                  "jobProgress.totalTokens as jobTotalTokens",
                  "jobProgress.costUsd as jobCostUsd",
                ]),
            )
            .with("ended", (qb) =>
              qb
                .selectFrom("endedJob as j")
                // The job's row as the statement found it, before it ended: what its records counted.
                .innerJoin("job as before", "before.id", "j.id")
                .select([
                  "j.id as jobId",
                  ...USAGE_COPIED_COLUMNS.map((column) => `j.${column}` as const),
                  "before.recordedTotalTokens",
                  "before.recordedCostUsd",
                  "before.recordedUsage",
                  "j.jobUsage",
                  "before.recordedToolCalls",
                  "j.jobToolCalls",
                  "j.jobTotalTokens",
                  "j.jobCostUsd",
                ]),
            ),
        )
          .returning("jobId")
          .execute();
        await trx
          .with("abandoned", (qb) =>
            qb
              .deleteFrom("jobDeletion")
              .where("runnerId", "=", runnerId)
              .returning("usageRecordId"),
          )
          .updateTable("usageRecord as u")
          .from("abandoned as a")
          .set({ hostDeletionOutcome: "abandoned", hostDeletionOutcomeAt: now })
          .whereRef("u.id", "=", "a.usageRecordId")
          .execute();
        // Its jobs not yet deleted whose files it has not confirmed removing, and its deleted jobs
        // whose files were abandoned, here or by a delete that found the Runner gone.
        const withFilesLeft = await trx
          .selectFrom("job")
          .select("id as jobId")
          .where("runnerId", "=", runnerId)
          .where("runnerFilesStatus", "is distinct from", "removed")
          .unionAll((eb) =>
            eb
              .selectFrom("usageRecord")
              .select("jobId")
              .where("runnerId", "=", runnerId)
              .where("hostDeletionOutcome", "=", "abandoned"),
          )
          .execute();
        return {
          keyId: runner.keyId,
          endedJobs: ended.map(({ jobId }) => jobId),
          jobsWithFilesLeft: withFilesLeft.map(({ jobId }) => jobId),
        };
      }),
    );
  });
}

/**
 * A deleted job as it reads: without its content, its final status, times and totals,
 * `snapshot`, with when it was deleted, `deletedAt`, and the deletion of its files its Runner still
 * owes, requested at `deletionRequestedAt`, while it waits.
 */
function toDeletedJob(
  snapshot: Pick<JobDeletionRow, (typeof DELETED_JOB_COLUMNS)[number]>,
  deletedAt: Date,
  deletionRequestedAt: Date | null,
): Job {
  return withOutcome(
    {
      id: snapshot.jobId,
      createdAt: snapshot.createdAt,
      startedAt: snapshot.startedAt,
      endedAt: snapshot.endedAt,
      usage: { totalTokens: snapshot.totalTokens, cost: { totalUsd: snapshot.costUsd } },
      // A deleted job's reports went with its content, and it shows no Runner.
      lastReportedAt: null,
      deletedAt,
      ...(deletionRequestedAt !== null
        ? { pendingControl: { type: "delete", requestedAt: deletionRequestedAt } }
        : {}),
    },
    // A deleted job's message went with its content.
    { status: snapshot.status, failureReason: snapshot.failureReason, failureMessage: null },
  );
}

/**
 * A deleted job as it reads while its Runner still owes the deletion of its files, from the
 * snapshot that deletion keeps; or nothing, once its files are gone or when the hub has no such
 * job.
 */
async function readDeletedJob(db: Kysely<Database>, jobId: JobId): Promise<Job | undefined> {
  const row = await db
    .selectFrom("jobDeletion")
    .select([...DELETED_JOB_COLUMNS, "requestedAt"])
    .where("jobId", "=", jobId)
    .executeTakeFirst();
  // The deletion is requested as the job is deleted.
  return row && toDeletedJob(row, row.requestedAt, row.requestedAt);
}

/** What a list of jobs is filtered by, each filter optional, and where its page starts. */
export interface JobListQuery {
  statuses: readonly JobStatus[];
  labels?: Labels;
  batchId?: string;
  customId?: string;
  runnerId?: RunnerId;
  /** Whether the job's status must be unknown (`statusUnknownOf`), or known; either when absent. */
  statusUnknown?: boolean;
  after?: JobId;
  limit: number;
}

/** What `statusUnknownOf` reads of a listed job, `j` and its progress `p`. */
function listedJobOf(
  eb: ExpressionBuilder<Database & { j: JobRow; p: JobProgressRow }, "j" | "p">,
): StatusUnknownInput {
  return {
    status: eb.ref("j.status"),
    placedAt: eb.ref("j.placedAt"),
    runnerId: eb.ref("j.runnerId"),
    lastReportedAt: eb.ref("p.lastReportedAt"),
  };
}

/**
 * Read progress only for candidate jobs, without joining the whole progress table. A job and its
 * progress row are created together, so this reads the same timestamp as an inner join.
 */
function lastReportedAtOf(jobId: Expression<JobId>) {
  return expressionBuilder<Database>()
    .selectFrom("jobProgress")
    .select("jobProgress.lastReportedAt")
    .whereRef("jobProgress.jobId", "=", jobId)
    .$asScalar();
}

/**
 * A page of jobs matching `query`, newest first, after the job `query.after`: at most
 * `query.limit` of them, without their content, and whether more follow.
 */
export function listJobs(query: JobListQuery) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const retention = yield* JobDataRetention;
    return yield* database.query(async (db) => {
      const { statuses, labels, batchId, customId, runnerId, statusUnknown, after, limit } = query;
      const now = new Date();
      let selection = db.selectFrom("job as j").select("j.id");
      if (statuses.length > 0) {
        selection = selection.where("j.status", "=", (eb) => eb.fn.any(eb.val([...statuses])));
      }
      if (labels !== undefined && Object.keys(labels).length > 0) {
        selection = selection.where("j.labels", "@>", labels);
      }
      if (batchId !== undefined) {
        selection = selection.where("j.batchUid", "=", (eb) =>
          eb.selectFrom("batch").select("batch.uid").where("batch.id", "=", batchId),
        );
      }
      if (customId !== undefined) selection = selection.where("j.customId", "=", customId);
      if (runnerId !== undefined) selection = selection.where("j.runnerId", "=", runnerId);
      if (after !== undefined) selection = selection.where("j.id", "<", after);
      if (statusUnknown !== undefined) {
        selection = selection.where((eb) => {
          const unknown = isStatusUnknown(
            {
              status: eb.ref("j.status"),
              placedAt: eb.ref("j.placedAt"),
              runnerId: eb.ref("j.runnerId"),
              // Keep the ordered scan of placed jobs from reading unrelated progress rows.
              lastReportedAt: lastReportedAtOf(eb.ref("j.id")),
            },
            now,
          );
          return statusUnknown ? unknown : eb.not(unknown);
        });
      }
      // Read just IDs for the page so e.g. the index on (runnerId, id) can supply it without
      // visiting a job's row. Load the displayed fields and progress for that page afterwards.
      const page = selection
        .orderBy("j.id", "desc")
        // One more than the page, to learn whether more follow.
        .limit(limit + 1);
      const rows = await db
        .with("page", () => page)
        .selectFrom("page")
        .innerJoin("job as j", "j.id", "page.id")
        .innerJoin("jobProgress as p", "p.jobId", "j.id")
        .select((eb) => [
          ...LISTED_JOB_COLUMNS.map((column) => `j.${column}` as const),
          ...(["totalTokens", "costUsd", "toolCalls", "lastReportedAt"] as const).map(
            (column) => `p.${column}` as const,
          ),
          blockedByOf(
            {
              status: eb.ref("j.status"),
              placedAt: eb.ref("j.placedAt"),
              batchUid: eb.ref("j.batchUid"),
              runnerId: eb.ref("j.runnerId"),
              inCanary: eb.ref("j.inCanary"),
              modelBudgetUsd: eb.ref("j.modelBudgetUsd"),
              costUsd: eb.ref("p.costUsd"),
            },
            now,
          ).as("blockedBy"),
          batchIdOf(eb.ref("j.batchUid")).as("batchId"),
          runnerOf(eb.ref("j.runnerId"), now).as("runner"),
          statusUnknownOf(listedJobOf(eb), now).as("statusUnknown"),
          resumableUntilOf(resumableJobOf(eb), now).as("resumableUntil"),
          pruneAfterOf(endedJobOf(eb), retention).as("pruneAfter"),
        ])
        .orderBy("page.id", "desc")
        .execute();
      return {
        // Read without their content, which the contract's `ListedJob` leaves out of the answer.
        jobs: rows.slice(0, limit).map((row) =>
          toApiJob({
            ...row,
            output: null,
            artifacts: null,
            failureMessage: null,
            activity: null,
          }),
        ),
        hasMore: rows.length > limit,
      } satisfies JobsPage;
    });
  });
}

/** What a list reads of a job's row: its columns without its output and its failure's message. */
const LISTED_JOB_COLUMNS = [
  "id",
  "status",
  "createdAt",
  "startedAt",
  "endedAt",
  "runTimeoutSeconds",
  "modelBudgetUsd",
  "failureReason",
  "pendingControl",
  "pendingControlRequestedAt",
  "prunedAt",
  "customId",
  "labels",
  ...SUBMITTER_COLUMNS,
] as const satisfies readonly (typeof JOB_COLUMNS)[number][];

/** A filtered job count for each value, with the value as its column name. */
export function jobCountsBy<Value extends string, Counted extends Value>(
  column: Expression<Value | null>,
  values: readonly Counted[],
) {
  const eb = expressionBuilder();
  // Counted restricts the values, but Kysely needs a concrete column type to infer the filter operand.
  const text: Expression<string | null> = column;
  return values.map((value) => eb.fn.countAll<number>().filterWhere(text, "=", value).as(value));
}

/**
 * The Organization's unfinished jobs by recorded status, with separate counts of queued and running
 * jobs whose status the hub cannot confirm (`isStatusUnknown`).
 */
export function countJobs() {
  return Db.use((database) =>
    database.query((db): Promise<JobCounts> => {
      const now = new Date();
      // One statement, so every count is of the same moment. The partial index on unfinished jobs'
      // statuses can cover the counts by status, though Postgres still reads the rows on pages a
      // vacuum has not marked all-visible.
      const totals = db
        .selectFrom("job")
        .where("job.status", "in", UNFINISHED)
        .select((eb) => jobCountsBy(eb.ref("job.status"), UNFINISHED));
      const unknown = db
        .selectFrom("job")
        // A placed job has a Runner (`job_placedAt_check`). When most queued jobs are unplaced,
        // this lets Postgres skip them using the partial index on unfinished jobs by Runner.
        .where("job.runnerId", "is not", null)
        .where((where) =>
          isStatusUnknown(
            {
              status: where.ref("job.status"),
              placedAt: where.ref("job.placedAt"),
              runnerId: where.ref("job.runnerId"),
              lastReportedAt: lastReportedAtOf(where.ref("job.id")),
            },
            now,
          ),
        )
        .select((eb) => jobCountsBy(eb.ref("job.status"), QUEUED_OR_RUNNING));
      return db
        .selectFrom(totals.as("totals"))
        .crossJoin(unknown.as("unknown"))
        .select((eb) => [
          eb.fn.toJson("totals").as("jobCounts"),
          eb.fn.toJson("unknown").as("statusUnknownJobCounts"),
        ])
        .executeTakeFirstOrThrow();
    }),
  );
}

/** A matching job in the Events page's left join has all the columns of a job read. */
function hasJob(row: Nullable<SelectedJob>): row is SelectedJob {
  return row.id !== null;
}

/**
 * A page of a job's events, or a 404 if the job is missing and a 410 once it is pruned.
 * Each stored row holds one report, or says where a part of the job's archive is. Split the selected
 * rows into events and skip those at or before the cursor in the requested order (IDs at or below it
 * for ascending, at or above it for descending). Zero starts the read.
 */
export function readJobEvents(
  jobId: JobId,
  after: EventId,
  limit: number,
  order: JobEventOrder = "asc",
) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const descending = order === "desc";
    const retention = yield* JobDataRetention;
    const row = yield* database.query((db) => {
      const chunks = db.selectFrom("jobEventChunk").where("jobId", "=", jobId);
      const next = chunks
        .select((eb) => [
          "lastId",
          "events",
          "startByte",
          "endByte",
          eb.fn
            .coalesce(
              eb.fn<number>("octet_length", ["events"]),
              eb("endByte", "-", eb.ref("startByte")),
            )
            .as("size"),
        ])
        .$if(after > 0, (qb) => qb.where("lastId", descending ? "<" : ">", after))
        .orderBy("lastId", order)
        .limit(limit);
      const sized = db.selectFrom(next.as("next")).select((eb) => [
        "next.lastId",
        "next.events",
        "next.startByte",
        "next.endByte",
        eb(
          eb.fn.sum<number>("next.size").over((over) => over.orderBy("next.lastId", order)),
          "-",
          eb.ref("next.size"),
        ).as("before"),
      ]);
      const journal = db
        .selectFrom("job")
        .where("id", "=", jobId)
        .select((eb) => [
          "id",
          "status",
          "prunedAt",
          archiveUploadOf(eb.ref("job.archiveSha256")).as("archiveId"),
          chunks
            .select("lastId")
            .orderBy("lastId", descending ? "asc" : "desc")
            .limit(1)
            .as("endChunkId"),
        ]);
      return (
        db
          .with("pageChunks", (qb) =>
            qb
              .selectFrom(sized.as("sized"))
              .select(["sized.lastId", "sized.events", "sized.startByte", "sized.endByte"])
              // Include the first row even when one Event alone exceeds the budget.
              .where("sized.before", "<", MAX_PAGE_BYTES),
          )
          .selectFrom(journal.as("journal"))
          // A sample page of 100 Events measured 35 KB. The Events budget is 1 MiB with room
          // for one oversized Event. A success Event can fill most of a 100 MiB Node or 32 MiB
          // Workers WebSocket message. Activity has no smaller byte cap, and names come from
          // separate writes. Read the job only when the page can reach the newest end. Splitting
          // its chunks into Events below can still exhaust the page's count or byte budget.
          .leftJoin(selectJobs(db, retention).as("shown"), (join) =>
            join.onRef("shown.id", "=", "journal.id").on((eb) => {
              if (descending) return eb.lit(after === 0);
              const ids = eb.selectFrom("pageChunks").select("lastId");
              // An empty forward read is already caught up, including before the first Event.
              return eb.or([eb.not(eb.exists(ids)), eb("journal.endChunkId", "in", ids)]);
            }),
          )
          .selectAll("shown")
          .select([
            "journal.endChunkId",
            "journal.status as pageStatus",
            "journal.prunedAt as eventsPrunedAt",
            "journal.archiveId",
          ])
          .select((eb) => [
            jsonArrayFrom(eb.selectFrom("pageChunks").selectAll()).as("chunks"),
            // The cursor's report may hold earlier events. Read it outside the older rows' byte
            // budget because even a very large report might have no lines below the cursor.
            descending && after > 0
              ? jsonObjectFrom(
                  chunks
                    .select(["lastId", "events", "startByte", "endByte"])
                    .where("lastId", ">=", after)
                    .orderBy("lastId")
                    .limit(1),
                ).as("boundary")
              : eb.lit(null).as("boundary"),
          ])
          .executeTakeFirst()
      );
    });
    if (!row) return yield* Effect.fail(new NotFound());

    const {
      chunks: stored,
      boundary,
      endChunkId,
      pageStatus,
      eventsPrunedAt,
      archiveId,
      ...job
    } = row;
    if (eventsPrunedAt !== null) return yield* Effect.fail(new JobPruned());
    const events: JobEvent[] = [];
    const page = (hasMore: boolean): JobEventsPage => ({
      events,
      hasMore,
      status: pageStatus,
      ...(hasJob(job) && (descending || !hasMore) && { job: toApiJob(job) }),
    });

    // jsonArrayFrom aggregates the rows without an ORDER BY inside json_agg.
    const chunks = Array.sortWith(
      boundary ? [boundary, ...stored] : stored,
      (chunk) => chunk.lastId,
      descending ? Order.flip(Order.Number) : Order.Number,
    );
    let bytes = 0;
    for (const chunk of chunks) {
      const text =
        archiveId !== null && chunk.startByte !== null && chunk.endByte !== null
          ? yield* readUploadText(archiveId, { start: chunk.startByte, end: chunk.endByte })
          : (chunk.events ?? "");
      const lines = String.linesIterator(text);
      for (const line of descending ? Array.reverse(lines) : lines) {
        const event = z.parse(jobEventSchema, JSON.parse(line));
        if (after > 0 && (descending ? event.id >= after : event.id <= after)) continue;
        const size = Buffer.byteLength(line) + 1;
        if (events.length === limit || (events.length > 0 && bytes + size > MAX_PAGE_BYTES)) {
          return page(true);
        }
        events.push(event);
        bytes += size;
      }
    }
    const lastChunk = chunks.at(-1);
    // Reports add Events only to an unfinished run and record a journalled end with its last
    // Event. Even when the end has no Event of its own, an ascending page with no more Events
    // and a final job status has reached the end of that run.
    return page(lastChunk !== undefined && lastChunk.lastId !== endChunkId);
  });
}

/**
 * How many closed jobs a sweep archives at most. Each takes one of the 10,000 requests Cloudflare
 * allows a run of the Cron Trigger, which also deletes files.
 */
const ARCHIVE_BATCH = 4000;

/**
 * Archives jobs once they are closed: ended, and no longer resumable (`resumableUntilOf`), so that
 * nothing adds to their events. Only where files have room of their own.
 */
export const archiveJobs = Effect.gen(function* () {
  if (!(yield* FileStore).archives) return;
  const database = yield* Db;
  const closed = yield* database.query((db) =>
    db
      .selectFrom("job as j")
      .select(["j.id", "j.runId"])
      .where("j.status", "in", FINAL_STATUSES)
      .where("j.archiveSha256", "is", null)
      // Pruning beside another sweep's archiving can leave a pruned job a row of events.
      .where("j.prunedAt", "is", null)
      // An hour after the deadline, as the instance that allows a resume may have a slower clock.
      .where((eb) => eb(resumableUntilOf(resumableJobOf(eb), hourAgo()), "is", null))
      .where((eb) =>
        eb.or([
          eb("j.input", "is not", null),
          eb.exists(
            eb.selectFrom("jobEventChunk as c").select("c.jobId").whereRef("c.jobId", "=", "j.id"),
          ),
        ]),
      )
      .orderBy("j.id")
      .limit(ARCHIVE_BATCH)
      .execute(),
  );
  yield* archiveEach(closed);
});
