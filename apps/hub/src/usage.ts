import type { DistributiveOmit } from "@orpc/shared";
import {
  type Labels,
  MAX_USAGE_DAYS,
  parseUsagePeriod,
  USAGE_PERIOD_ERROR,
  rankedUsageSchema,
  type SpendLimit,
  type UsageGroupBy,
  type UsageReport,
} from "contract";
import { DateTime, Duration, Effect } from "effect";
import {
  type AbortableQueryOptions,
  type Expression,
  type ExpressionBuilder,
  expressionBuilder,
  type Kysely,
  type QueryCreator,
  type Selectable,
  sql,
} from "kysely";
import { jsonArrayFrom, jsonBuildObject } from "kysely/helpers/postgres";
import * as z from "zod/mini";

import { requireRolePermission } from "./auth/auth.ts";
import { Db } from "./db/database.ts";
import type { Database, JobStatus, OrganizationId, RunnerId, SubmitterKind } from "./db/types.ts";
import { InvalidInput } from "./invalid-input.ts";
import { batchIdOf, blockedByOf } from "./jobs.ts";
import {
  budgetLeft,
  exceedsLimitLeft,
  reservedForPlaced,
  spentThisMonth,
  startOfNextMonth,
} from "./spend-limit.ts";

// The Organization's usage, added up from its Usage records: each records what one job used up to
// one of its ends, since its previous end, and stays when the job is deleted. A record counts on
// the UTC day of the transaction that wrote it (`recordedAt`, ADR 0044).

/** What a read of usage asks for, beside its window. */
export interface UsageQuery {
  period?: string;
  from?: string;
  to?: string;
  groupBy?: UsageGroupBy;
  /** With `groupBy`, how many groups to name; the rest are summed together. */
  limit: number;
  batchId?: string;
  /** Who submitted the jobs, by kind and ID. */
  submitter?: { kind: SubmitterKind; id: string };
  runnerId?: RunnerId;
  statuses: readonly JobStatus[];
  labels?: Labels;
}

/** How many days a read covers when it names no `from`. */
const DEFAULT_DAYS = 30;

/**
 * The first day a window may hold: Postgres reads no year 0000 in a date, as its calendar goes from
 * 1 BC to AD 1.
 */
const FIRST_DAY = DateTime.makeUnsafe("0001-01-01");

/**
 * The usage `query` asks for, read under the signed-in member's role. A role lacking the permission
 * gets a 403. An invalid window gets the problem with the window.
 */
export function readUsage(role: string, query: UsageQuery) {
  return Effect.gen(function* () {
    yield* requireRolePermission(role, { usage: ["read"] });
    // The database’s clock dates recordedAt (ADR 0044). The hub’s clock dates the read and its window.
    const now = yield* DateTime.now;
    const today = DateTime.startOf(now, "day");
    const window = yield* windowOf(query, today);
    const report = yield* Db.use((database) =>
      database.cancellableQuery((db, options) => selectUsage(db, window, query, options)),
    );
    return { ...report, today: DateTime.formatIsoDateUtc(today), readAt: DateTime.toDateUtc(now) };
  });
}

/** The Organization's monthly spend limit and what counts against it, read under the member's role. */
export function readSpendLimit(role: string) {
  return Effect.gen(function* () {
    yield* requireRolePermission(role, { usage: ["read"] });
    return yield* Db.use((database) => database.query(selectSpendLimit));
  });
}

/** Sets the Organization's monthly spend limit, or removes it with null, under the member's role. */
export function setSpendLimit(
  role: string,
  organizationId: OrganizationId,
  monthlySpendLimitUsd: number | null,
) {
  return Effect.gen(function* () {
    yield* requireRolePermission(role, { usage: ["limit"] });
    return yield* Db.use((database) =>
      database.query(async (db) => {
        await db
          .insertInto("organizationSettings")
          .values({ organizationId, monthlySpendLimitUsd })
          .onConflict((conflict) =>
            conflict.column("organizationId").doUpdateSet({ monthlySpendLimitUsd }),
          )
          .execute();
        return await selectSpendLimit(db);
      }),
    );
  });
}

function selectSpendLimit(db: Kysely<Database>): Promise<SpendLimit> {
  const now = new Date();
  return db
    .selectNoFrom((eb) => [
      eb
        .selectFrom("organizationSettings")
        .select("monthlySpendLimitUsd")
        .$asScalar()
        .as("monthlyUsd"),
      spentThisMonth().as("spentUsd"),
      reservedForPlaced().as("reservedUsd"),
      eb
        .selectFrom("job as j")
        .innerJoin("jobProgress as p", "p.jobId", "j.id")
        .select((agg) => agg.fn.countAll<number>().as("jobsWaiting"))
        .where("j.status", "=", "queued")
        // Implied by the next condition, and checked first, so its Batch lookups are only for jobs
        // the limit keeps waiting: none without a limit.
        .where((job) =>
          exceedsLimitLeft(budgetLeft(job.ref("j.modelBudgetUsd"), job.ref("p.costUsd"))),
        )
        .where((job) =>
          job(
            blockedByOf(
              {
                status: job.ref("j.status"),
                placedAt: job.ref("j.placedAt"),
                batchUid: job.ref("j.batchUid"),
                runnerId: job.ref("j.runnerId"),
                inCanary: job.ref("j.inCanary"),
                modelBudgetUsd: job.ref("j.modelBudgetUsd"),
                costUsd: job.ref("p.costUsd"),
              },
              now,
            ),
            "=",
            "spendLimit",
          ),
        )
        .$asScalar()
        .$notNull()
        .as("jobsWaiting"),
      startOfNextMonth().as("resetsAt"),
    ])
    .executeTakeFirstOrThrow();
}

/** A window of whole UTC days, from `from` to `to`, both included, as `YYYY-MM-DD`. */
interface Window {
  from: string;
  to: string;
}

function refused(path: "period" | "from" | "to", message: string) {
  return Effect.fail(new InvalidInput({ problems: [{ message, path: [path] }] }));
}

/**
 * Resolve a rolling period, a calendar month or explicit dates. Both ends are included,
 * and a requested end after `today` stops at `today`.
 * With no period or start date, take `DEFAULT_DAYS` ending on the effective last day.
 * A refusal names the input that put the window outside its bounds.
 */
function windowOf({ period, from, to }: UsageQuery, today: DateTime.Utc) {
  const last = to === undefined ? today : DateTime.min(DateTime.makeUnsafe(to), today);
  let count = DEFAULT_DAYS;
  if (period !== undefined) {
    if (from !== undefined || to !== undefined)
      return refused("period", "Choose a period or give from and to separately");
    const parsed = parseUsagePeriod(period);
    if (!parsed) return refused("period", USAGE_PERIOD_ERROR);
    if (parsed.kind === "days") {
      count = parsed.days;
    } else {
      const first = DateTime.makeUnsafe(`${parsed.month}-01`);
      if (DateTime.isLessThan(first, FIRST_DAY)) return refused("period", USAGE_PERIOD_ERROR);
      if (DateTime.isGreaterThan(first, today))
        return refused("period", "The month must have begun");
      return Effect.succeed({
        from: DateTime.formatIsoDateUtc(first),
        to: DateTime.formatIsoDateUtc(DateTime.min(DateTime.endOf(first, "month"), today)),
      });
    }
  }
  const first =
    from === undefined ? DateTime.subtract(last, { days: count - 1 }) : DateTime.makeUnsafe(from);
  const tooEarly = `Must be ${DateTime.formatIsoDateUtc(FIRST_DAY)} or later`;
  if (DateTime.isLessThan(last, FIRST_DAY)) return refused("to", tooEarly);
  if (DateTime.isLessThan(first, FIRST_DAY)) {
    if (from !== undefined) return refused("from", tooEarly);
    const earliestEnd = DateTime.add(FIRST_DAY, { days: DEFAULT_DAYS - 1 });
    return refused(
      "to",
      `Must be ${DateTime.formatIsoDateUtc(earliestEnd)} or later without \`from\`, which is then ${DEFAULT_DAYS - 1} days before \`to\``,
    );
  }
  if (DateTime.isGreaterThan(first, today)) return refused("from", "Must not be after today");
  if (DateTime.isGreaterThan(first, last)) return refused("from", "Must not be after `to`");
  if (Duration.toDays(DateTime.distance(first, last)) + 1 > MAX_USAGE_DAYS)
    return refused("from", `Must be at most ${MAX_USAGE_DAYS} days before \`to\`, counting both`);
  return Effect.succeed({
    from: DateTime.formatIsoDateUtc(first),
    to: DateTime.formatIsoDateUtc(last),
  });
}

/** The Usage records `query` asks for, those the hub wrote in `window`, to select from. */
function recordsOf(qb: QueryCreator<Database>, window: Window, query: UsageQuery) {
  let records = qb
    .selectFrom("usageRecord")
    .where("usageRecord.recordedAt", ">=", (eb) =>
      utcMidnightOf(eb, eb.cast(eb.val(window.from), "date")),
    )
    .where("usageRecord.recordedAt", "<", (eb) =>
      utcMidnightOf(eb, eb(eb.cast(eb.val(window.to), "date"), "+", eb.lit(1))),
    );
  const { statuses, labels, batchId, submitter, runnerId } = query;
  if (statuses.length > 0) {
    records = records.where("usageRecord.status", "=", (eb) => eb.fn.any(eb.val(statuses)));
  }
  if (labels !== undefined && Object.keys(labels).length > 0) {
    records = records.where("usageRecord.labels", "@>", labels);
  }
  if (batchId !== undefined) {
    records = records.where("usageRecord.batchUid", "=", (eb) =>
      eb.selectFrom("batch").select("batch.uid").where("batch.id", "=", batchId),
    );
  }
  if (submitter !== undefined) {
    records = records
      .where("usageRecord.submitterKind", "=", submitter.kind)
      .where("usageRecord.submitterId", "=", submitter.id);
  }
  if (runnerId !== undefined) records = records.where("usageRecord.runnerId", "=", runnerId);
  return records;
}

/**
 * The first instant of the UTC day `day`, worked out by Postgres from the calendar date: a
 * JavaScript `Date` would be sent in the local time zone, whose offset in some years had seconds
 * that node-postgres drops.
 */
function utcMidnightOf(eb: ExpressionBuilder<Database, "usageRecord">, day: Expression<unknown>) {
  return eb.fn<Date>("timezone", [eb.cast(eb.val("UTC"), "text"), eb.cast(day, "timestamp")]);
}

/** The UTC day a record counts on. */
function dayOf(eb: ExpressionBuilder<Database, "usageRecord">) {
  return eb
    .cast<Date>(
      eb.fn("timezone", [eb.cast(eb.val("UTC"), "text"), eb.ref("usageRecord.recordedAt")]),
      "date",
    )
    .as("day");
}

/** Every day of `window`, as `day`. */
function daysOf(qb: QueryCreator<Database>, window: Window) {
  return qb
    .selectFrom((eb) =>
      eb
        .fn<{ series: Date }>("generate_series", [
          // Without time zones, so every step is a day.
          eb.cast(eb.val(window.from), "timestamp"),
          eb.cast(eb.val(window.to), "timestamp"),
          eb.cast(eb.val("1 day"), sql`interval`),
        ])
        .as("series"),
    )
    .select((eb) => eb.cast<Date>("series.series", "date").as("day"));
}

/** Tokens and cost as the API shows them, after Postgres has added them up. */
function usageOf(totalTokens: Expression<number>, totalUsd: Expression<number>) {
  return jsonBuildObject({ totalTokens, cost: jsonBuildObject({ totalUsd }) });
}

/** Each Usage record is one job end, even when it used no tokens. */
function recordCounts(tokens: Expression<number>, cost: Expression<number>) {
  const eb = expressionBuilder();
  return [
    eb.fn.countAll<number>().as("jobEnds"),
    eb.cast<number>(eb.fn.sum(tokens), "bigint").as("totalTokens"),
    eb.fn.sum<number>(cost).as("costUsd"),
  ];
}

/** The window and its remainder both sum counts, with zeros for an empty set. */
function sumCounts(ends: Expression<number>, tokens: Expression<number>, cost: Expression<number>) {
  const eb = expressionBuilder();
  const sum = (value: Expression<number>) => eb.fn.coalesce(eb.fn.sum<number>(value), eb.lit(0));
  return {
    jobEnds: eb.cast<number>(sum(ends), "bigint"),
    usage: usageOf(eb.cast<number>(sum(tokens), "bigint"), sum(cost)),
  };
}

/** One statement, so the daily totals and the ranked groups count the same job ends. */
async function selectUsage(
  db: Kysely<Database>,
  window: Window,
  query: UsageQuery,
  options: AbortableQueryOptions,
): Promise<DistributiveOmit<UsageReport, "today" | "readAt">> {
  const records = recordsOf(db, window, query);
  const grouping = query.groupBy === undefined ? undefined : groupingOf(query.groupBy, records);
  const report = db
    .with("records", () =>
      records.select((eb) => [
        dayOf(eb),
        "usageRecord.totalTokens",
        "usageRecord.costUsd",
        ...(grouping?.recordFields ?? []),
      ]),
    )
    .with("dayTotals", (qb) =>
      qb
        .selectFrom("records")
        .groupBy("day")
        .select((eb) => ["day", ...recordCounts(eb.ref("totalTokens"), eb.ref("costUsd"))]),
    )
    .with("report", (qb) =>
      qb.selectFrom("dayTotals").select((eb) => {
        const totals = sumCounts(eb.ref("jobEnds"), eb.ref("totalTokens"), eb.ref("costUsd"));
        return [
          totals.jobEnds.as("jobEnds"),
          totals.usage.as("usage"),
          jsonArrayFrom(
            eb
              .selectFrom(daysOf(qb, window).as("d"))
              .leftJoin("dayTotals as dt", "dt.day", "d.day")
              .select((day) => [
                "d.day as date",
                day.fn.coalesce("dt.jobEnds", day.lit(0)).as("jobEnds"),
                usageOf(
                  day.fn.coalesce("dt.totalTokens", day.lit(0)),
                  day.fn.coalesce("dt.costUsd", day.lit(0)),
                ).as("usage"),
              ])
              .orderBy("d.day"),
          ).as("days"),
        ];
      }),
    );
  if (grouping === undefined) {
    const row = await report.selectFrom("report").selectAll().executeTakeFirstOrThrow(options);
    return { ...window, ...row };
  }
  const row = await report
    .with("groupTotals", (qb) =>
      qb
        .selectFrom("records")
        .groupBy(grouping.keys)
        .select(grouping.keys)
        .select((eb) => recordCounts(eb.ref("totalTokens"), eb.ref("costUsd")))
        .select((eb) => grouping.aggregate?.(eb.ref("recordedAt")) ?? []),
    )
    .with("ranked", (qb) =>
      qb
        .selectFrom("groupTotals")
        .selectAll()
        .select((eb) =>
          eb.fn
            .agg<number>("row_number", [])
            .over((over) =>
              grouping.keys.reduce(
                (order, key) => order.orderBy(key),
                over.orderBy("costUsd", "desc").orderBy("totalTokens", "desc"),
              ),
            )
            .as("rank"),
        ),
    )
    .selectFrom("report")
    .selectAll()
    .select((eb) => [
      jsonArrayFrom(
        eb
          .selectFrom("ranked as g")
          .where("g.rank", "<=", query.limit)
          .select((top) => [
            "g.jobEnds",
            // Only groups shown need a Batch, Runner or submitter name.
            grouping.publicField,
            usageOf(top.ref("g.totalTokens"), top.ref("g.costUsd")).as("usage"),
          ])
          .orderBy("g.rank"),
      ).as("groups"),
      eb
        .selectFrom("ranked as g")
        .where("g.rank", ">", query.limit)
        .select((rest) =>
          jsonBuildObject({
            groups: rest.fn.countAll<number>(),
            ...sumCounts(rest.ref("g.jobEnds"), rest.ref("g.totalTokens"), rest.ref("g.costUsd")),
          }).as("other"),
        )
        .$asScalar()
        .as("other"),
    ])
    .executeTakeFirstOrThrow(options);
  return {
    ...window,
    ...row,
    // SQL widens the status to text and the submitter name to nullable for both kinds.
    ...z.parse(rankedUsageSchema, { groupBy: query.groupBy, groups: row.groups }),
  };
}

/**
 * The columns of the ranked groups, as `g`, written out so each grouping can build its public
 * field where it is declared. Passing the ranked columns in instead would check each name, but
 * every grouping would take all of them; the grouping's own query, which each test runs, catches a
 * column this grouping does not rank.
 */
type GroupIdentity = Pick<
  Selectable<Database["usageRecord"]>,
  "batchUid" | "runnerId" | "submitterKind" | "submitterId" | "recordedAt"
> & { status: string; labelValue: string | null };

/**
 * Keeps each grouping's parts together: its keys, the record fields they are read from, any extra
 * aggregate and the public field built from them.
 */
function groupingOf(groupBy: UsageGroupBy, records: ReturnType<typeof recordsOf>) {
  const record = expressionBuilder<Database, "usageRecord">();
  const top = expressionBuilder<Database & { g: GroupIdentity }, "g">();
  switch (groupBy) {
    case "batch": {
      // The UUIDv7 breaks ties in Batch creation order (ADR 0036).
      const keys = ["batchUid"] as const;
      // A Batch is never deleted, so its row names it.
      return {
        keys,
        recordFields: keys,
        publicField: batchIdOf(top.ref("g.batchUid")).as("batchId"),
      };
    }
    case "submitter": {
      const keys = ["submitterKind", "submitterId"] as const;
      // An older transaction can write a higher ID. Choose the latest recordedAt first, then
      // the highest record ID among ends recorded at that time.
      const name = records
        .select("usageRecord.submitterName")
        .whereRef("usageRecord.recordedAt", "=", top.ref("g.recordedAt"))
        .whereRef("usageRecord.submitterKind", "=", top.ref("g.submitterKind"))
        .whereRef("usageRecord.submitterId", "=", top.ref("g.submitterId"))
        .orderBy("usageRecord.id", "desc")
        .limit(1)
        .$asScalar();
      return {
        keys,
        recordFields: [...keys, "recordedAt"] as const,
        // There is no submitter index. Taking the maximum while grouping avoids searching the
        // window again for each top submitter and lets the name lookup use the recordedAt index.
        aggregate: (recordedAt: Expression<Date>) => [
          expressionBuilder().fn.max(recordedAt).as("recordedAt"),
        ],
        publicField: jsonBuildObject({
          kind: top.ref("g.submitterKind"),
          id: top.ref("g.submitterId"),
          name,
        }).as("submitter"),
      };
    }
    case "runner": {
      const keys = ["runnerId"] as const;
      const id = top.ref("g.runnerId");
      const name = top
        .selectFrom("runner")
        .select("runner.name")
        .whereRef("runner.id", "=", id)
        .$asScalar();
      return {
        keys,
        recordFields: keys,
        publicField: top
          .case()
          .when(id, "is", null)
          .then(top.lit(null))
          .else(top.fn("json_strip_nulls", [jsonBuildObject({ id, name })]))
          .end()
          .as("runner"),
      };
    }
    case "status": {
      const keys = ["status"] as const;
      // Equal-cost, equal-token statuses sort by their API spelling.
      return {
        keys,
        recordFields: [record.cast<string>("usageRecord.status", "text").as("status")],
        publicField: top.ref("g.status").as("status"),
      };
    }
    default:
      return {
        keys: ["labelValue"] as const,
        recordFields: [
          record
            .fn<string | null>("jsonb_extract_path_text", [
              record.ref("usageRecord.labels"),
              record.val(groupBy.slice("label:".length)),
            ])
            .as("labelValue"),
        ],
        publicField: top.ref("g.labelValue").as("labelValue"),
      };
  }
}
