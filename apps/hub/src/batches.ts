import {
  type AddedJobs,
  type Batch,
  type BatchCreation,
  type BatchesPage,
  type BatchStatus,
  type JobLimits,
  type Labels,
  type ListedBatch,
  type ToolCalls,
  BREAKER_DEFAULTS,
  ControlRefused,
  IdReused,
  type JobSubmission,
  jobStatusSchema,
  labelsSchema,
  MAX_LABELS,
  NotFound,
} from "contract";
import { Array, Effect, Order, Struct } from "effect";
import {
  type Expression,
  expressionBuilder,
  type SqlBool,
  type Kysely,
  type NotNull,
  sql,
  type Transaction,
} from "kysely";
import { v7 as uuidv7 } from "uuid";
import * as z from "zod/mini";

import type { Caller } from "./auth/auth.ts";
import { Db, DB_SCHEMA, jsonRows } from "./db/database.ts";
import {
  type BatchRow,
  BatchUid,
  type Database,
  JobId,
  type JobStatus,
  type NewBatch,
  type NewJob,
  type OrganizationId,
  type RunnerId,
  type SubmitterKind,
  type UsageRecordId,
} from "./db/types.ts";
import { lockHeldBlobs, storeInputFiles, unheldFileProblems } from "./input-files.ts";
import { InvalidInput } from "./invalid-input.ts";
import {
  apiSubmitterOf,
  contentHashOf,
  blockedByFrom,
  hasUnfinishedCanary,
  isOutsideUnfinishedCanary,
  jobCountsBy,
  insertUsageRecords,
  limitProblems,
  summedToolCalls,
  outputContractProblems,
  isStatusUnknown,
  type Submitter,
  SUBMITTER_COLUMNS,
  submitterColumns,
  UNFINISHED,
  USAGE_COPIED_COLUMNS,
} from "./jobs.ts";
import { modelForNewBatch } from "./models.ts";
import { requireSecretUse, unknownSecretProblems } from "./secrets.ts";

// Batches: every job belongs to one, the jobs added together, which run the Batch's agent and are
// released, paused and cancelled as one. A Batch's row keeps only what its jobs cannot tell: its
// agent, labels and breaker, its pause and its cancel, and the breaker's counts and Canary; its
// counts by status and its cost are read from its jobs.
//
// Locks: a Batch is locked before its jobs wherever both are: by a Batch's cancel, an add and a
// breaker's resume of it, by a report that ends jobs (several Batches in the order of their IDs),
// and by a job's resume. Placement locks jobs and reads their Batches without a lock, so it never
// waits on a Batch (ADR 0033).

/** The breaker a creation asks for, as the Batch's row stores it: both null for none. */
function breakerOf(given: BatchCreation["breaker"]) {
  if (given === false) return { canary: null, maxFailurePercent: null };
  const tuned = given === true ? {} : given;
  return {
    canary: tuned.canary ?? BREAKER_DEFAULTS.canary,
    maxFailurePercent: tuned.maxFailurePercent ?? BREAKER_DEFAULTS.maxFailurePercent,
  };
}

/** The breaker a Batch's row stores, as the API reports it. */
function apiBreakerOf(row: { canary: number | null; maxFailurePercent: number | null }) {
  return row.canary === null || row.maxFailurePercent === null
    ? (false as const)
    : { canary: row.canary, maxFailurePercent: row.maxFailurePercent };
}

const BATCH_COLUMNS = [
  "id",
  "createdAt",
  "labels",
  "canary",
  "maxFailurePercent",
  "pausedBy",
  "cancelledAt",
  ...SUBMITTER_COLUMNS,
] as const satisfies readonly (keyof BatchRow)[];

function hasUnfinishedJobs(countFor: (status: JobStatus) => Expression<number>) {
  const eb = expressionBuilder();
  return eb.or(UNFINISHED.map((status) => eb(countFor(status), ">", 0)));
}

/**
 * A cancel clears the pause and the Batch takes no more jobs and resumes none. It stays active
 * until its Runners stop its unfinished jobs.
 */
function batchStatus(
  cancelledAt: Expression<BatchRow["cancelledAt"]>,
  pausedBy: Expression<BatchRow["pausedBy"]>,
  anyUnfinishedJob: Expression<SqlBool>,
) {
  const eb = expressionBuilder();
  return eb
    .case()
    .when(eb.and([eb(cancelledAt, "is not", null), eb.not(anyUnfinishedJob)]))
    .then(eb.val<BatchStatus>("cancelled"))
    .when(pausedBy, "is not", null)
    .then(eb.val<BatchStatus>("paused"))
    .else(eb.val<BatchStatus>("active"))
    .end();
}

type BatchKey = readonly [column: "id", value: string] | readonly [column: "uid", value: BatchUid];

/**
 * The Batch identified by its `uid` or by the ID the API shows, as the API reports it, with its
 * jobs' counts and usage read from them; or nothing when there is no such Batch.
 */
function selectBatch(db: Kysely<Database>, [column, value]: BatchKey, now: Date) {
  return (
    db
      // Materializing the Batch runs its Canary check once for the whole Batch, outside the per-job scan.
      .with(
        (cte) => cte("b").materialized(),
        (qb) =>
          qb
            .selectFrom("batch")
            .select(BATCH_COLUMNS)
            .select("uid")
            .select((eb) => hasUnfinishedCanary(eb.ref("batch.uid")).as("unfinishedCanary"))
            // A deployment serves one Organization, so the public ID alone finds the Batch (ADR 0007).
            .where(column, "=", value),
      )
      .selectFrom("b")
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom("job as j")
            .innerJoin("jobProgress as p", "p.jobId", "j.id")
            .whereRef("j.batchUid", "=", "b.uid")
            .select((agg) => [
              ...jobCountsBy(agg.ref("j.status"), jobStatusSchema.options),
              agg.fn
                .countAll<number>()
                .filterWhere(
                  blockedByFrom(
                    {
                      status: agg.ref("j.status"),
                      placedAt: agg.ref("j.placedAt"),
                      inCanary: agg.ref("j.inCanary"),
                    },
                    {
                      pausedBy: agg.ref("b.pausedBy"),
                      unfinishedCanary: agg.ref("b.unfinishedCanary"),
                    },
                  ),
                  "=",
                  "batchCanary",
                )
                .as("jobsWaitingForCanary"),
              agg.fn
                .countAll<number>()
                .filterWhere(
                  isStatusUnknown(
                    {
                      status: agg.ref("j.status"),
                      placedAt: agg.ref("j.placedAt"),
                      runnerId: agg.ref("j.runnerId"),
                      lastReportedAt: agg.ref("p.lastReportedAt"),
                    },
                    now,
                  ),
                )
                .as("statusUnknown"),
              // Added up as Postgres's exact `numeric` and `bigint`, not in JavaScript.
              agg
                .cast<number>(agg.fn.coalesce(agg.fn.sum("p.totalTokens"), agg.lit(0)), "bigint")
                .as("totalTokens"),
              agg.fn.coalesce(agg.fn.sum<number>("p.costUsd"), agg.lit(0)).as("costUsd"),
            ])
            .as("j"),
        (join) => join.onTrue(),
      )
      .select(BATCH_COLUMNS)
      .selectAll("j")
      // Its jobs' tool calls added up by tool name, apart from the counts and sums above, so that
      // expanding each job's names multiplies neither.
      .select((eb) =>
        summedToolCalls(
          eb
            .selectFrom("job as cj")
            .innerJoin("jobProgress as cp", "cp.jobId", "cj.id")
            .crossJoinLateral((each) =>
              each
                .fn<{ key: string; value: string }>("jsonb_each_text", [each.ref("cp.toolCalls")])
                .as("count"),
            )
            .whereRef("cj.batchUid", "=", "b.uid")
            .select(["count.key", "count.value"]),
        ).as("toolCalls"),
      )
      .select((eb) =>
        batchStatus(
          eb.ref("b.cancelledAt"),
          eb.ref("b.pausedBy"),
          hasUnfinishedJobs((status) => eb.ref(`j.${status}`)),
        ).as("status"),
      )
  );
}

function batchOf(
  row: ListedBatchRow & { totalTokens: number; costUsd: number; toolCalls: ToolCalls },
): Batch {
  return {
    ...listedBatchOf(row),
    usage: { totalTokens: row.totalTokens, cost: { totalUsd: row.costUsd } },
    toolCalls: row.toolCalls,
  };
}

export async function readBatch(db: Kysely<Database>, key: BatchKey) {
  const row = await selectBatch(db, key, new Date()).executeTakeFirst();
  return row && batchOf(row);
}

/** What `listedBatchOf` reads of a Batch: its row, and its jobs' counts. */
type ListedBatchRow = Pick<BatchRow, (typeof BATCH_COLUMNS)[number]> &
  Batch["jobCounts"] &
  Pick<Batch, "jobsWaitingForCanary"> & { status: BatchStatus; statusUnknown: number };

/** A Batch as a list shows it, from its row and its jobs' counts. */
function listedBatchOf(row: ListedBatchRow): ListedBatch {
  return {
    id: row.id,
    createdAt: row.createdAt,
    status: row.status,
    submitter: apiSubmitterOf(row),
    pausedBy: row.pausedBy,
    ...(row.cancelledAt !== null && row.status !== "cancelled"
      ? { pendingControl: { type: "cancel" as const, requestedAt: row.cancelledAt } }
      : {}),
    labels: row.labels,
    breaker: apiBreakerOf(row),
    jobCounts: Struct.pick(row, jobStatusSchema.options),
    jobsWaitingForCanary: row.jobsWaitingForCanary,
    statusUnknownJobs: row.statusUnknown,
  };
}

export interface BatchListQuery {
  statuses: readonly BatchStatus[];
  labels?: Labels;
  /** The last Batch's ID on the previous page. */
  after?: string;
  limit: number;
}

/**
 * A page of Batches, newest first by their `uid`, which follows their creation, with their jobs'
 * counts; or `InvalidInput` naming `after` when it names no Batch.
 */
export function listBatches(query: BatchListQuery) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const page = yield* database.query(async (db) => {
      const { statuses, labels, after, limit } = query;
      const now = new Date();
      // Include the cursor itself, ahead of the page and regardless of its filters. An empty
      // filtered page then still shows whether the cursor existed in this statement's snapshot.
      const cursorRows = after === undefined ? 0 : 1;
      const rows = await db
        .with("page", (qb) => {
          let selection = qb
            .selectFrom("batch as b")
            .select(BATCH_COLUMNS)
            .select("b.uid")
            .where((eb) => {
              const filters = [];
              if (statuses.length > 0) {
                // For a paused-only page, rule out unpaused Batches before looking at their jobs;
                // batchStatus gives "paused" only to a Batch with `pausedBy` set.
                if (statuses.every((status) => status === "paused")) {
                  filters.push(eb("b.pausedBy", "is not", null));
                }
                const unfinishedJob = eb.exists(
                  eb
                    .selectFrom("job")
                    .select("job.id")
                    .whereRef("job.batchUid", "=", "b.uid")
                    .where("job.status", "in", UNFINISHED),
                );
                filters.push(
                  eb(
                    batchStatus(eb.ref("b.cancelledAt"), eb.ref("b.pausedBy"), unfinishedJob),
                    "in",
                    statuses,
                  ),
                );
              }
              if (labels !== undefined && Object.keys(labels).length > 0) {
                filters.push(eb("b.labels", "@>", labels));
              }
              const matches = eb.and(filters);
              return after === undefined ? matches : eb.or([eb("b.id", "=", after), matches]);
            });
          if (after !== undefined) {
            selection = selection.where((eb) =>
              eb(
                "b.uid",
                "<=",
                eb
                  .selectFrom("batch as a")
                  // A deployment serves one Organization, so the ID alone finds the Batch (ADR 0007).
                  .where("a.id", "=", after)
                  .select("a.uid")
                  .limit(1),
              ),
            );
          }
          // Keep the cursor when supplied, the requested page, and one extra row to detect a next page.
          return selection.orderBy("b.uid", "desc").limit(cursorRows + limit + 1);
        })
        // Skip the cursor and count jobs only for Batches shown on this page.
        .with("shown", (qb) =>
          qb
            .selectFrom("page")
            .select(["page.uid", "page.pausedBy"])
            .select((eb) => hasUnfinishedCanary(eb.ref("page.uid")).as("unfinishedCanary"))
            .orderBy("page.uid", "desc")
            .offset(cursorRows)
            .limit(limit),
        )
        // Counted from the jobs' rows alone, which the index on a job's Batch and status answers.
        .with("counts", (qb) =>
          qb
            .selectFrom("job as j")
            .innerJoin("shown", "shown.uid", "j.batchUid")
            .groupBy("j.batchUid")
            .select((agg) => [
              "j.batchUid",
              ...jobCountsBy(agg.ref("j.status"), jobStatusSchema.options),
            ]),
        )
        .with("canaryWait", (qb) =>
          qb
            .selectFrom("job as j")
            .innerJoin("shown", "shown.uid", "j.batchUid")
            .where("j.status", "=", "queued")
            .where("j.placedAt", "is", null)
            // A Batch pause takes precedence over waiting for its Canary.
            .where("shown.pausedBy", "is", null)
            .where((eb) =>
              isOutsideUnfinishedCanary(eb.ref("j.inCanary"), eb.ref("shown.unfinishedCanary")),
            )
            .groupBy("j.batchUid")
            .select((agg) => ["j.batchUid", agg.fn.countAll<number>().as("jobsWaitingForCanary")]),
        )
        .with("unknown", (qb) =>
          qb
            .selectFrom("job as j")
            .innerJoin("shown", "shown.uid", "j.batchUid")
            .innerJoin("jobProgress as p", "p.jobId", "j.id")
            .where((eb) =>
              isStatusUnknown(
                {
                  status: eb.ref("j.status"),
                  placedAt: eb.ref("j.placedAt"),
                  runnerId: eb.ref("j.runnerId"),
                  lastReportedAt: eb.ref("p.lastReportedAt"),
                },
                now,
              ),
            )
            .groupBy("j.batchUid")
            .select((agg) => ["j.batchUid", agg.fn.countAll<number>().as("statusUnknown")]),
        )
        .selectFrom("page")
        .leftJoin("counts", "counts.batchUid", "page.uid")
        .leftJoin("canaryWait", "canaryWait.batchUid", "page.uid")
        .leftJoin("unknown", "unknown.batchUid", "page.uid")
        .selectAll("page")
        .select((eb) => {
          const countOrZero = (status: JobStatus) =>
            eb.fn.coalesce(`counts.${status}` as const, eb.lit(0));
          return [
            batchStatus(
              eb.ref("page.cancelledAt"),
              eb.ref("page.pausedBy"),
              hasUnfinishedJobs(countOrZero),
            ).as("status"),
            ...jobStatusSchema.options.map((status) => countOrZero(status).as(status)),
            eb.fn.coalesce("canaryWait.jobsWaitingForCanary", eb.lit(0)).as("jobsWaitingForCanary"),
            eb.fn.coalesce("unknown.statusUnknown", eb.lit(0)).as("statusUnknown"),
          ];
        })
        .orderBy("page.uid", "desc")
        .execute();
      if (after !== undefined && rows.length === 0) return undefined;
      return {
        batches: rows.slice(cursorRows, cursorRows + limit).map(listedBatchOf),
        hasMore: rows.length > cursorRows + limit,
      } satisfies BatchesPage;
    });
    if (!page) {
      return yield* Effect.fail(
        new InvalidInput({ problems: [{ message: "No Batch has this ID", path: ["after"] }] }),
      );
    }
    return page;
  });
}

/** The Batch `id`, or a 404 error. */
export function getBatch(id: string) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const batch = yield* database.query((db) => readBatch(db, ["id", id]));
    if (!batch) return yield* Effect.fail(new NotFound());
    return batch;
  });
}

/** The agent of the Batch `id`, as its creation gave it, with the model and limits it took. */
export function getBatchAgent(id: string) {
  return Effect.gen(function* () {
    const database = yield* Db;
    const agent = yield* database.query((db) =>
      db
        .selectFrom("batch")
        .select([
          "instructions",
          "modelProvider",
          "secrets",
          "modelId",
          "thinkingLevel",
          "outputContract",
          "runTimeoutSeconds",
          "modelBudgetUsd",
        ])
        // A deployment serves one Organization, so the public ID alone finds the Batch (ADR 0007).
        .where("id", "=", id)
        .limit(1)
        .executeTakeFirst(),
    );
    if (!agent) return yield* Effect.fail(new NotFound());
    const { instructions, modelProvider, modelId, thinkingLevel, ...rest } = agent;
    return {
      ...rest,
      instructions: instructions ?? undefined,
      model: { provider: modelProvider, modelId },
      thinkingLevel,
    };
  });
}

/**
 * Creates or matches the Batch by its ID and creation content, then submits the requested jobs
 * under their custom IDs. Invalid inputs, a new Batch above the configured limits, or one whose
 * model no registered Runner offers get 400.
 * Reusing a Batch or custom ID with different content gets 422. Adding a new job after a cancel
 * gets 409. Each refusal leaves the Batch and jobs as they were.
 */
export function createBatch(
  creation: BatchCreation,
  organizationId: OrganizationId,
  submitter: Submitter,
  settings: JobLimits,
) {
  return Effect.gen(function* () {
    const { agent, jobs = [] } = creation;
    const agentLimitProblems = () =>
      limitProblems(agent, settings).map(({ message, path }) => ({
        message,
        path: ["agent", ...path],
      }));
    const schemaProblems = outputContractProblems(agent.outputContract.schema).map((message) => ({
      message,
      path: ["agent", "outputContract", "schema"],
    }));
    // An invalid schema cannot match an accepted agent. A bad job can still name a Batch
    // whose agent was accepted before a maximum fell.
    const problems = [
      ...schemaProblems,
      ...(schemaProblems.length ? agentLimitProblems() : []),
      ...jobProblems(jobs, creation.labels),
    ];
    if (problems.length) return yield* Effect.fail(new InvalidInput({ problems }));
    const breaker = breakerOf(creation.breaker);
    // A UUIDv4 when the creation gives none, as a retry key is: random, so it says nothing of
    // when the Batch was made, which its `uid`, a UUIDv7, orders by (ADR 0036).
    const id = creation.id ?? crypto.randomUUID();
    // The content a creation under the same ID must repeat, with the breaker as it resolves, so
    // `true` and the defaults spelled out are the same. The agent is hashed as sent: a default
    // model changes under a caller who repeats the same request, where the breaker's do not.
    const contentHash = contentHashOf({
      agent,
      labels: creation.labels,
      breaker: apiBreakerOf(breaker),
    });
    const { batch, jobs: added } = yield* submissionTransaction(async (trx) => {
      const now = new Date();
      const model = await modelForNewBatch(trx, agent);
      const unknownSecrets = await unknownSecretProblems(trx, agent.secrets ?? {});
      // A concurrent creation with the same ID waits here for the first to commit, then inserts
      // nothing; the select after it sees the committed Batch.
      const inserted = await trx
        .insertInto("batch")
        .values({
          uid: BatchUid(uuidv7()),
          organizationId,
          id,
          contentHash,
          instructions: agent.instructions,
          modelProvider: model.settings.provider,
          modelId: model.settings.modelId,
          thinkingLevel: model.settings.thinkingLevel,
          secrets: agent.secrets ?? {},
          outputContract: agent.outputContract,
          runTimeoutSeconds: agent.runTimeoutSeconds ?? settings.runTimeoutSeconds.default,
          modelBudgetUsd: agent.modelBudgetUsd ?? settings.modelBudgetUsd.default,
          labels: creation.labels,
          ...breaker,
          canaryPlacesLeft: breaker.canary ?? 0,
          ...submitterColumns(submitter),
          createdAt: now,
          pausedBy: null,
          pausedAt: null,
          breakerTrippedAt: null,
          cancelledAt: null,
        } satisfies NewBatch)
        .onConflict((conflict) => conflict.constraint("batch_id_organizationId_key").doNothing())
        .returning("uid")
        .executeTakeFirst();
      // Current maxima and the models offered now govern only a new Batch. A repeat after a maximum
      // falls, the default model changes or a Runner leaves still uses the accepted agent, its
      // model and its stored limits, including for new jobs.
      if (inserted) {
        const newBatchProblems = [...agentLimitProblems(), ...model.problems, ...unknownSecrets];
        if (newBatchProblems.length) throw new InvalidInput({ problems: newBatchProblems });
        return addJobsAndReadBatch(trx, inserted.uid, jobs, submitter);
      }
      const row = await trx
        .selectFrom("batch")
        .select(["uid", "contentHash"])
        .where("id", "=", id)
        .where("organizationId", "=", organizationId)
        .executeTakeFirstOrThrow();
      if (row.contentHash !== contentHash) {
        const message = "The ID was already used for a Batch with other content";
        throw new IdReused({
          message,
          cause: new InvalidInput({ problems: [{ message, path: ["id"] }] }),
        });
      }
      return addJobsAndReadBatch(trx, row.uid, jobs, submitter);
    });
    return { ...batch, jobs: added };
  });
}

/**
 * Input files sorted by path, as a content hash compares them: the same files in another order are
 * the same content.
 */
function filesByPath(files: JobSubmission["files"]) {
  return Array.sort(
    files,
    Order.mapInput(Order.String, (file: { path: string }) => file.path),
  );
}

/**
 * What is wrong with `jobs`, to be added to a Batch with `labels`, that the hub checks once the
 * request's shape is valid, with paths from the request: labels over the limit with the Batch's, and
 * a job with neither an input nor Input files. A creation refuses these in one answer with its
 * agent's Output schema problems, which the hub also checks.
 */
function jobProblems(jobs: readonly JobSubmission[], labels: Batch["labels"]) {
  const batchLabelCount = Object.keys(labels).length;
  return jobs.flatMap((job, index) => {
    const problems: { message: string; path: (string | number)[] }[] = [];
    // The Batch's labels and the job's own each pass, but together may be too many. Only the
    // count can fail, so the contract's check runs on a job whose count is over the limit, for its
    // words, and not on every job of a request beneath the Batch's labels.
    const added = Object.keys(job.labels).filter((key) => !Object.hasOwn(labels, key)).length;
    const merged =
      batchLabelCount + added > MAX_LABELS
        ? z.safeParse(labelsSchema, { ...labels, ...job.labels })
        : { success: true as const };
    for (const issue of merged.success ? [] : merged.error.issues) {
      problems.push({
        message: `${issue.message}, the Batch's included`,
        path: ["jobs", index, "labels"],
      });
    }
    // A job with neither would be the same work as every other. Checked here, as Zod's `extend`
    // refuses to replace a key of a refined object, and the CLI's `jobs submit` replaces the
    // submission's `customId`.
    if (job.input === undefined && job.files.length === 0) {
      problems.push({
        message: "Must be given for a job without Input files",
        path: ["jobs", index, "input"],
      });
    }
    return problems;
  });
}

/**
 * Adds `jobs` to the Batch `batchId`, all or none, and returns the Batch with each job in the order
 * given and whether this add created it. A job whose custom ID the Batch already has with the same
 * content is the job already added. Fails with a 404 error for no such Batch; with the problems of
 * invalid jobs; then with a 422 error for a custom ID held with different content; then with a
 * 409 error if a cancelled Batch would gain a job. New jobs take the Batch's labels beneath their own
 * and its agent's limits, and the Canary's places left, in order.
 */
export function addJobs(
  batchId: string,
  jobs: readonly JobSubmission[],
  submitter: Submitter,
  caller: Caller,
) {
  return Effect.gen(function* () {
    const database = yield* Db;
    // A Batch's row, labels and agent never change, so they are read for the checks without a
    // lock, and its row is locked by its `uid` below. A deployment serves one Organization, so the
    // ID alone finds the Batch (ADR 0007).
    const frozen = yield* database.query((db) =>
      db
        .selectFrom("batch")
        .select(["uid", "labels", "secrets"])
        .where("id", "=", batchId)
        .executeTakeFirst(),
    );
    if (!frozen) return yield* Effect.fail(new NotFound());
    const { uid } = frozen;
    yield* requireSecretUse(caller, frozen.secrets);
    const problems = jobProblems(jobs, frozen.labels);
    if (problems.length > 0) return yield* Effect.fail(new InvalidInput({ problems }));
    return yield* submissionTransaction((trx) => addJobsAndReadBatch(trx, uid, jobs, submitter));
  });
}

/** A refusal must reject Kysely's callback so it rolls back even a Batch just inserted. */
function submissionTransaction<A>(work: (trx: Transaction<Database>) => Promise<A>) {
  return Db.use((database) =>
    database.query(
      (db) => db.transaction().execute(work),
      // Only these submission refusals belong to the create/add contracts.
      (thrown) =>
        thrown instanceof InvalidInput ||
        thrown instanceof IdReused ||
        thrown instanceof ControlRefused
          ? thrown
          : undefined,
    ),
  );
}

async function addJobsAndReadBatch(
  trx: Transaction<Database>,
  uid: BatchUid,
  jobs: readonly JobSubmission[],
  submitter: Submitter,
): Promise<AddedJobs> {
  const entries = jobs.length ? await addJobsInTransaction(trx, uid, jobs, submitter) : [];
  // The answer's `jobs` follow the request, a job's IDs for each, and the Batch beside them is one
  // record (ADR 0050).
  const row = await selectBatch(trx, ["uid", uid], new Date()).executeTakeFirstOrThrow();
  return {
    batch: batchOf(row),
    jobs: entries.map(({ id, created, job }) => ({ created, job: { id, customId: job.customId } })),
  };
}

async function addJobsInTransaction(
  trx: Transaction<Database>,
  uid: BatchUid,
  jobs: readonly JobSubmission[],
  submitter: Submitter,
) {
  // Each job with its content as a later add under the same custom ID must repeat it.
  const given = jobs.map((job, index) => ({
    index,
    job,
    contentHash: contentHashOf({
      input: job.input,
      files: filesByPath(job.files),
      labels: job.labels,
    }),
  }));
  // Locked first, so the Batch's controls and other adds come before or after this one, and
  // its Canary's places are taken once.
  const locked = await trx
    .selectFrom("batch")
    .select(["cancelledAt", "canaryPlacesLeft", "organizationId"])
    .where("uid", "=", uid)
    .forUpdate()
    .executeTakeFirstOrThrow();
  // The jobs the Batch already has under these custom IDs, locked in the order of their IDs
  // against their deletion, so each job the answer names still exists when the add commits; before
  // their blobs, as a deletion locks a job and then its blobs.
  const existing = await trx
    .selectFrom("job")
    .select(["id", "customId", "contentHash"])
    .where("batchUid", "=", uid)
    .where("customId", "=", (eb) => eb.fn.any(eb.val(jobs.map((job) => job.customId))))
    .orderBy("id")
    .forKeyShare()
    .execute();
  const byCustomId = new Map(existing.map((row) => [row.customId, row]));
  const reused = given.flatMap(({ job, contentHash }, index) => {
    const found = byCustomId.get(job.customId);
    return found && found.contentHash !== contentHash
      ? [
          {
            message: "Already used in the Batch for a job with other content",
            path: ["jobs", index, "customId"],
          },
        ]
      : [];
  });
  if (reused.length > 0) {
    throw new IdReused({
      message: z.prettifyError({ issues: reused }),
      cause: new InvalidInput({ problems: reused }),
    });
  }
  // Each job given, in order: the one the Batch already has under its custom ID, or a new
  // one, whose ID, a UUID v7, is minted in the order given, which placement follows.
  const entries = given.map((entry) => {
    const found = byCustomId.get(entry.job.customId);
    return found
      ? { ...entry, id: found.id, created: false }
      : { ...entry, id: JobId(uuidv7()), created: true };
  });
  const fresh = entries.filter(({ created }) => created);
  if (fresh.length > 0) {
    // Their files' blobs, locked against deletion before any job names them; a Blob the
    // Organization does not hold is invalid input, refused before a cancel. Only the new jobs', as
    // a job already there is repeated by its content hash, after its files are deleted too.
    const files = fresh.map(({ index, job }) => ({ index, files: job.files }));
    const held = await lockHeldBlobs(
      trx,
      locked.organizationId,
      files.flatMap((each) => each.files),
    );
    const unheld = unheldFileProblems(files, held);
    if (unheld.length > 0) throw new InvalidInput({ problems: unheld });
    // A new runnable job would undo the cancel unseen. An exact retry only reads held jobs.
    if (locked.cancelledAt !== null) {
      throw new ControlRefused({ message: "The Batch is cancelled, so it takes no new jobs" });
    }
    await insertJobs(
      trx,
      uid,
      fresh.map(({ id, job, contentHash }, order) => ({
        id,
        customId: job.customId,
        input: job.input,
        labels: job.labels,
        contentHash,
        inCanary: order < locked.canaryPlacesLeft,
      })),
      submitter,
    );
    await storeInputFiles(
      trx,
      fresh.map(({ id, job }) => ({ jobId: id, files: job.files })),
    );
    const taken = Math.min(fresh.length, locked.canaryPlacesLeft);
    if (taken > 0) {
      await trx
        .updateTable("batch")
        .set((eb) => ({ canaryPlacesLeft: eb("canaryPlacesLeft", "-", taken) }))
        .where("uid", "=", uid)
        .execute();
    }
  }
  return entries;
}

/**
 * Inserts the new `jobs` of the Batch whose row is `uid`, given as one JSON parameter, in the transaction
 * `trx`: each queued, with the Batch's limits, copied in SQL, and with the progress row its
 * Runner's reports update, starting from nothing stored and nothing used. Each job is given with its
 * own labels, and its row takes the Batch's beneath them in SQL, so the parameter does not repeat
 * the Batch's labels for every job.
 */
async function insertJobs(
  trx: Transaction<Database>,
  uid: BatchUid,
  jobs: Pick<NewJob, "id" | "customId" | "input" | "labels" | "contentHash" | "inCanary">[],
  submitter: Submitter,
) {
  const jobStatus = sql.id(DB_SCHEMA, "jobStatus");
  const submitterKind = sql.id(DB_SCHEMA, "submitterKind");
  const now = new Date();
  const recorded = submitterColumns(submitter);
  await trx
    .with("inserted", (qb) =>
      qb
        .insertInto("job")
        .columns([
          "id",
          "organizationId",
          "batchUid",
          "status",
          "input",
          "labels",
          "customId",
          "contentHash",
          "runTimeoutSeconds",
          "modelBudgetUsd",
          "inCanary",
          ...SUBMITTER_COLUMNS,
          "createdAt",
        ])
        .expression(
          qb
            .selectFrom((eb) => jsonRows(eb, jobs))
            .crossJoin("batch")
            .where("batch.uid", "=", uid)
            .select((eb) => {
              const field = (name: "id" | "customId" | "input" | "contentHash" | "inCanary") =>
                eb.ref("row.value", "->>").key(name);
              return [
                eb.cast<JobId>(field("id"), "uuid").as("id"),
                "batch.organizationId",
                "batch.uid as batchUid",
                eb.cast<JobStatus>(eb.val("queued"), jobStatus).as("status"),
                field("input").as("input"),
                // `||` and `->` bind alike in Postgres, from the left, so the job's labels take
                // parentheses to be read before they are laid over the Batch's.
                eb("batch.labels", "||", eb.parens(eb.ref("row.value", "->").key("labels"))).as(
                  "labels",
                ),
                field("customId").as("customId"),
                field("contentHash").as("contentHash"),
                "batch.runTimeoutSeconds",
                "batch.modelBudgetUsd",
                eb.cast<boolean>(field("inCanary"), "boolean").as("inCanary"),
                eb
                  .cast<SubmitterKind>(eb.val(recorded.submitterKind), submitterKind)
                  .as("submitterKind"),
                eb.cast<string>(eb.val(recorded.submitterId), "text").as("submitterId"),
                eb.cast<string | null>(eb.val(recorded.submitterName), "text").as("submitterName"),
                eb.cast<Date>(eb.val(now), "timestamptz").as("createdAt"),
              ];
            }),
        )
        .returning("id"),
    )
    .insertInto("jobProgress")
    .columns(["jobId"])
    .expression((eb) => eb.selectFrom("inserted").select("inserted.id"))
    .execute();
}

/** What a Batch control does: nothing, a refusal saying why, or a change. */
type BatchDecision =
  | { kind: "unchanged" }
  | { kind: "refused"; why: string }
  | { kind: "changed"; hints: (RunnerId | "live")[] };

/**
 * Starts a new Canary of the Batch whose row is `uid`, of `canary` jobs, in the transaction `trx` that holds
 * the Batch's lock: the jobs of the last one leave it, the first `canary` jobs not yet sent to a
 * Runner join it in the order they were added, and the places left go to the jobs added next.
 * Returns how many places are left.
 */
async function startCanary(trx: Transaction<Database>, uid: BatchUid, canary: number) {
  const { joined } = await trx
    .with("candidate", (qb) =>
      qb
        .selectFrom("job")
        .select("id")
        .where("batchUid", "=", uid)
        .where("status", "=", "queued")
        .where("placedAt", "is", null)
        .orderBy("id")
        .limit(canary),
    )
    // The jobs leaving and joining, locked together in the order of their IDs, as jobs are locked
    // among themselves (ADR 0033). A candidate sent to a Runner while its lock waited no longer
    // matches once it is granted, and does not join.
    .with("locked", (qb) =>
      qb
        .selectFrom("job")
        .select((eb) => [
          "job.id",
          eb
            .and([
              eb("job.id", "in", eb.selectFrom("candidate").select("candidate.id")),
              eb("job.status", "=", "queued"),
              eb("job.placedAt", "is", null),
            ])
            .$castTo<boolean>()
            .as("joins"),
        ])
        .where("job.batchUid", "=", uid)
        .where((eb) =>
          eb.or([
            eb("job.inCanary", "=", true),
            eb.and([
              eb("job.id", "in", eb.selectFrom("candidate").select("candidate.id")),
              eb("job.status", "=", "queued"),
              eb("job.placedAt", "is", null),
            ]),
          ]),
        )
        .orderBy("job.id")
        .forUpdate(),
    )
    .with("flagged", (qb) =>
      qb
        .updateTable("job")
        .from("locked")
        .set((eb) => ({ inCanary: eb.ref("locked.joins") }))
        .whereRef("job.id", "=", "locked.id")
        .returning("locked.joins"),
    )
    .selectFrom("flagged")
    .select((eb) => eb.fn.countAll<number>().filterWhere("flagged.joins", "=", true).as("joined"))
    .executeTakeFirstOrThrow();
  return canary - joined;
}

/**
 * Pauses or resumes the Batch `id` and returns it, with the Runners to tell to sync now, or
 * fails with a 404 error or, for a cancelled Batch, a 409. A pause blocks the jobs not yet sent to
 * a Runner, and those added later. A resume releases them; a resume of the breaker's pause, or of a
 * caller's pause during which the breaker's rule tripped, restarts the breaker's counts and starts a
 * new Canary, since whoever releases it allows a new trial. Pausing a paused Batch, or resuming one
 * not paused, changes nothing.
 */
export function controlBatch(id: string, control: "pause" | "resume") {
  return Effect.gen(function* () {
    const database = yield* Db;
    const controlled = yield* database.query((db) =>
      db.transaction().execute(async (trx) => {
        // A deployment serves one Organization, so the ID alone finds the Batch (ADR 0007).
        const batch = await trx
          .selectFrom("batch")
          .select(["uid", "pausedBy", "breakerTrippedAt", "cancelledAt", "canary"])
          .where("id", "=", id)
          .forUpdate()
          .executeTakeFirst();
        if (!batch) return undefined;
        const { uid } = batch;
        const decision = ((): BatchDecision => {
          if (batch.cancelledAt !== null) return { kind: "refused", why: "The Batch is cancelled" };
          if (control === "pause") {
            return batch.pausedBy === null ? { kind: "changed", hints: [] } : { kind: "unchanged" };
          }
          return batch.pausedBy === null
            ? { kind: "unchanged" }
            : { kind: "changed", hints: ["live"] };
        })();
        if (decision.kind === "changed") {
          const now = new Date();
          if (control === "pause") {
            await trx
              .updateTable("batch")
              .set({ pausedBy: "caller", pausedAt: now })
              .where("uid", "=", uid)
              .execute();
          } else {
            const released = { pausedBy: null, pausedAt: null, breakerTrippedAt: null };
            const breakerResume = batch.pausedBy === "breaker" || batch.breakerTrippedAt !== null;
            if (breakerResume && batch.canary !== null) {
              const placesLeft = await startCanary(trx, uid, batch.canary);
              await trx
                .updateTable("batch")
                .set((eb) => ({
                  ...released,
                  // The counts restart from the ends recorded after this, the Batch's lock keeping
                  // its jobs' counted ends, which take it first, before or after.
                  countedAfterUsageRecordId: eb.fn.coalesce(
                    eb
                      .selectFrom("usageRecord")
                      .select((max) => max.fn.max<UsageRecordId | null>("id").as("id")),
                    eb.lit(0),
                  ),
                  countedEnds: 0,
                  countedFailures: 0,
                  canaryPlacesLeft: placesLeft,
                }))
                .where("uid", "=", uid)
                .execute();
            } else {
              await trx.updateTable("batch").set(released).where("uid", "=", uid).execute();
            }
          }
        }
        return { decision, batch: await readBatch(trx, ["uid", uid]) };
      }),
    );
    if (!controlled?.batch) return yield* Effect.fail(new NotFound());
    const { decision, batch } = controlled;
    if (decision.kind === "refused") {
      return yield* Effect.fail(new ControlRefused({ message: decision.why }));
    }
    return { batch, hints: decision.kind === "changed" ? decision.hints : [] };
  });
}

/**
 * Cancels the Batch `id` and returns it, with the Runners to tell to sync now, or fails with a
 * 404 error. Each unfinished job is cancelled by a job's own rules: at once where no Runner may be
 * running it, that is one not yet sent to a Runner or paused, and otherwise by a cancel that waits
 * for its Runner, replacing a waiting pause. The cancel also ends the Batch's pause, and is final,
 * also for a Batch whose jobs have all ended: it takes no new jobs, and resumes none. Cancelling a
 * cancelled Batch changes nothing.
 */
export function cancelBatch(id: string) {
  const jobStatus = sql.id(DB_SCHEMA, "jobStatus");
  return Effect.gen(function* () {
    const database = yield* Db;
    const now = new Date();
    const controlled = yield* database.query((db) =>
      db.transaction().execute(async (trx) => {
        // A deployment serves one Organization, so the ID alone finds the Batch (ADR 0007).
        const batch = await trx
          .selectFrom("batch")
          .select(["uid", "cancelledAt"])
          .where("id", "=", id)
          .forUpdate()
          .executeTakeFirst();
        if (!batch) return undefined;
        const { uid } = batch;
        if (batch.cancelledAt !== null) {
          return {
            hints: [],
            batch: await readBatch(trx, ["uid", uid]),
          };
        }
        // Its unfinished jobs, locked in the order of their IDs, as a report and a Runner's removal
        // lock jobs.
        await trx
          .selectFrom("job")
          .select("id")
          .where("batchUid", "=", uid)
          .where("status", "in", UNFINISHED)
          .orderBy("id")
          .forUpdate()
          .execute();
        await trx
          .updateTable("batch")
          .set({ cancelledAt: now, pausedBy: null, pausedAt: null, breakerTrippedAt: null })
          .where("uid", "=", uid)
          .execute();
        // Jobs no Runner may be running end now, each with the Usage record of its end.
        await insertUsageRecords(
          trx
            .with("endedJob", (qb) =>
              qb
                .updateTable("job")
                .from("jobProgress")
                .whereRef("jobProgress.jobId", "=", "job.id")
                .set((eb) => ({
                  status: eb.cast<JobStatus>(eb.val("cancelled"), jobStatus),
                  endedAt: now,
                  failureReason: null,
                  failureMessage: null,
                  pendingControl: null,
                  pendingControlRequestedAt: null,
                  // The end's Usage record, below, counts the job's totals from here on.
                  recordedTotalTokens: eb.ref("jobProgress.totalTokens"),
                  recordedCostUsd: eb.ref("jobProgress.costUsd"),
                  recordedUsage: eb.ref("jobProgress.usage"),
                  recordedToolCalls: eb.ref("jobProgress.toolCalls"),
                }))
                .where("job.batchUid", "=", uid)
                .where((eb) =>
                  eb.or([
                    eb("job.status", "=", "paused"),
                    eb.and([eb("job.status", "=", "queued"), eb("job.placedAt", "is", null)]),
                  ]),
                )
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
        ).execute();
        // Jobs a Runner may be running wait for it.
        const waiting = await trx
          .updateTable("job")
          .set({ pendingControl: "cancel", pendingControlRequestedAt: now })
          .where("batchUid", "=", uid)
          .where("status", "in", ["queued", "running"])
          .where("placedAt", "is not", null)
          .where((eb) => eb("pendingControl", "is distinct from", "cancel"))
          .returning("runnerId")
          // Placed jobs have a Runner (job_placedAt_check).
          .$narrowType<{ runnerId: NotNull }>()
          .execute();
        const hints = Array.dedupe(waiting.map(({ runnerId }) => runnerId));
        return {
          hints,
          batch: await readBatch(trx, ["uid", uid]),
        };
      }),
    );
    if (!controlled?.batch) return yield* Effect.fail(new NotFound());
    return { batch: controlled.batch, hints: controlled.hints };
  });
}

/**
 * Locks, in the transaction `trx`, the Batches with a breaker of the jobs `jobIds`, in the order of
 * their rows' IDs, before a report that ends them is applied, as a Batch is locked before its jobs
 * (ADR 0033); returns their rows' IDs.
 */
export async function lockBreakerBatches(trx: Transaction<Database>, jobIds: readonly JobId[]) {
  if (jobIds.length === 0) return [];
  const rows = await trx
    .selectFrom("batch")
    .select("uid")
    .where("uid", "in", (eb) =>
      eb
        .selectFrom("job")
        .select("batchUid")
        .where("id", "=", eb.fn.any(eb.val([...jobIds]))),
    )
    .where("canary", "is not", null)
    .orderBy("uid")
    .forUpdate()
    .execute();
  return rows.map(({ uid }) => uid);
}

/**
 * Adds, to the breaker's counts, the ends recorded in the Usage records `recorded`, in the
 * transaction `trx` that recorded them, and pauses each Batch they trip. An end counts when it
 * succeeded or failed; a cancelled end says nothing about the jobs' shared content. Only a report's
 * ends are counted: those the hub makes itself are cancels and Runner removals, whose
 * `runnerRemoved` failures say nothing about the content either. A job counts once, by its latest
 * end: a resume withdraws a failure counted since the Canary began (`controlJob`).
 *
 * A Batch trips when one of its Canary's jobs failed, or, once the Canary is over, when more than
 * `maxFailurePercent` of the jobs counted since it began failed, those of the Canary included. A
 * Batch a caller paused keeps counting without pausing, and records the trip for the caller's
 * resume, which then starts a new Canary as the breaker's would. `batches` are the Batches with a
 * breaker that `lockBreakerBatches` locked.
 */
export async function countEndsAndPauseTrippedBatches(
  trx: Transaction<Database>,
  recorded: readonly UsageRecordId[],
  batches: readonly BatchUid[],
  now: Date,
) {
  if (recorded.length === 0 || batches.length === 0) return;
  await trx
    .with("counted", (qb) =>
      qb
        .selectFrom("usageRecord as u")
        .innerJoin("job as j", "j.id", "u.jobId")
        .select((eb) => {
          const failed = eb("u.status", "=", "failed");
          return [
            "u.batchUid",
            eb.fn
              .countAll<number>()
              .filterWhere(eb.or([eb("u.status", "=", "succeeded"), failed]))
              .as("ends"),
            eb.fn.countAll<number>().filterWhere(failed).as("failures"),
            eb.fn
              .countAll<number>()
              .filterWhere(eb.and([failed, eb("j.inCanary", "=", true)]))
              .as("canaryFailures"),
          ];
        })
        .where("u.id", "=", (eb) => eb.fn.any(eb.val([...recorded])))
        .where("u.batchUid", "=", (eb) => eb.fn.any(eb.val([...batches])))
        .groupBy("u.batchUid"),
    )
    .updateTable("batch as b")
    .from("counted as c")
    .set((eb) => {
      // In parentheses, as Kysely writes a binary operation without them.
      const ends = eb.parens(eb.ref("b.countedEnds"), "+", eb.ref("c.ends"));
      const failures = eb.parens(eb.ref("b.countedFailures"), "+", eb.ref("c.failures"));
      // The Canary is over once its places are filled and its jobs have ended. Until then the
      // percentage waits, so that a job sent before the Canary began, still ending, does not judge
      // the Batch in the Canary's place; its end is counted, and judged with the Canary's. The
      // places left count too: a resume of the breaker's pause that finds fewer jobs to flag than
      // the Canary's places leaves the rest to jobs added later, and a Canary with no jobs yet has
      // not run.
      const canaryOver = eb.and([
        eb("b.canaryPlacesLeft", "=", eb.lit(0)),
        eb.not(hasUnfinishedCanary(eb.ref("b.uid"))),
      ]);
      const trips = eb.and([
        eb("b.cancelledAt", "is", null),
        eb.or([
          eb("c.canaryFailures", ">", eb.lit(0)),
          eb.and([
            canaryOver,
            eb(
              eb(failures, "*", eb.lit(100)),
              ">",
              eb(eb.ref("b.maxFailurePercent").$notNull(), "*", ends),
            ),
          ]),
        ]),
      ]);
      const pauses = eb.and([trips, eb("b.pausedBy", "is", null)]);
      return {
        countedEnds: ends,
        countedFailures: failures,
        pausedBy: eb
          .case()
          .when(pauses)
          .then(eb.val("breaker" as const))
          .else(eb.ref("b.pausedBy"))
          .end(),
        pausedAt: eb.case().when(pauses).then(eb.val(now)).else(eb.ref("b.pausedAt")).end(),
        breakerTrippedAt: eb
          .case()
          .when(eb.and([trips, eb("b.pausedBy", "=", "caller")]))
          .then(eb.fn.coalesce("b.breakerTrippedAt", eb.val(now)))
          .else(eb.ref("b.breakerTrippedAt"))
          .end(),
      };
    })
    .whereRef("b.uid", "=", "c.batchUid")
    .execute();
}
