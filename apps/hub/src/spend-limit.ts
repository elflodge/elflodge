import { type Expression, expressionBuilder, sql, type SqlBool } from "kysely";

import { greatest } from "./db/database.ts";
import type { Database, JobProgressRow, JobRow } from "./db/types.ts";

// The Organization's monthly spend limit (ADR 0054). A job is placed only while its whole budget
// fits under it, beside what the month has cost and what placed jobs may still cost. A deployment
// serves one Organization, so its settings are the table's only row.

/** The first instant of the UTC month, by the database's clock, which dates Usage records too. */
function startOfMonth() {
  const eb = expressionBuilder<Database>();
  return eb.fn<Date>("date_trunc", [eb.val("month"), eb.fn("now"), eb.val("UTC")]);
}

/** The first instant of the next UTC month. A plain `+` would add the month in the session's time zone. */
export function startOfNextMonth() {
  const eb = expressionBuilder<Database>();
  return eb.fn<Date>("date_add", [
    startOfMonth(),
    eb.cast(eb.val("1 month"), sql`interval`),
    eb.val("UTC"),
  ]);
}

/**
 * What the Organization has spent this month: its Usage records', and what unfinished jobs have cost
 * since their last record. A job paused since an earlier month spent nothing in this one. Its cost
 * counts again from its resume, as the month its end is recorded in takes it whole.
 */
export function spentThisMonth() {
  const eb = expressionBuilder<Database>();
  // Kysely does not parenthesise an operand, so a sum subtracted from the limit brings its own.
  return eb.parens(
    eb.fn.coalesce(
      eb
        .selectFrom("usageRecord")
        .select((agg) => agg.fn.sum<number>("costUsd").as("costUsd"))
        .where("recordedAt", ">=", startOfMonth()),
      eb.lit(0),
    ),
    "+",
    eb.fn.coalesce(
      eb
        .selectFrom("job as unfinished")
        .innerJoin("jobProgress", "jobProgress.jobId", "unfinished.id")
        .select((agg) =>
          agg.fn
            .sum<number>(agg("jobProgress.costUsd", "-", agg.ref("unfinished.recordedCostUsd")))
            .as("costUsd"),
        )
        .where("unfinished.status", "in", ["queued", "running", "paused"])
        // A job no Runner has held has cost nothing.
        .where("unfinished.runnerId", "is not", null)
        // Null from a resume until the new run's first report, so also for a job paused again before
        // that, which then counts until it ends.
        .where((job) =>
          job.or([
            job("unfinished.status", "!=", "paused"),
            job("jobProgress.lastReportedAt", "is", null),
            job("jobProgress.lastReportedAt", ">=", startOfMonth()),
          ]),
        ),
      eb.lit(0),
    ),
  );
}

/** What is set aside for placed jobs: what each may still cost under its budget. */
export function reservedForPlaced() {
  const eb = expressionBuilder<Database>();
  return eb.fn.coalesce(
    eb
      .selectFrom("job as placed")
      .innerJoin("jobProgress", "jobProgress.jobId", "placed.id")
      .select((agg) =>
        agg.fn
          .sum<number>(budgetLeft(agg.ref("placed.modelBudgetUsd"), agg.ref("jobProgress.costUsd")))
          .as("budgetLeft"),
      )
      .where("placed.placedAt", "is not", null)
      .where("placed.status", "in", ["queued", "running"]),
    eb.lit(0),
  );
}

/** What a job may still cost. A model call let through below the budget can take it past it. */
export function budgetLeft(
  modelBudgetUsd: Expression<JobRow["modelBudgetUsd"]>,
  costUsd: Expression<JobProgressRow["costUsd"]>,
) {
  const eb = expressionBuilder<Database>();
  return greatest(eb(modelBudgetUsd, "-", costUsd), eb.lit(0));
}

/**
 * What the limit leaves for jobs not yet placed, or null without a limit. It names no column of the
 * query it stands in, so Postgres works it out once for all its rows, and only if one needs it.
 */
export function limitLeft() {
  const eb = expressionBuilder<Database>();
  return eb
    .selectFrom("organizationSettings")
    .select((left) =>
      left(left("monthlySpendLimitUsd", "-", spentThisMonth()), "-", reservedForPlaced()).as(
        "left",
      ),
    )
    .where("monthlySpendLimitUsd", "is not", null)
    .$asScalar();
}

/**
 * Whether `usd` is more than `left`, what the limit leaves; false without a limit. Placement gives
 * `left` from a query of its own, to work it out once for the statement.
 */
export function exceedsLimitLeft(
  usd: Expression<number>,
  left: Expression<number | null> = limitLeft(),
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  return eb.fn.coalesce(eb(usd, ">", left), eb.lit(false));
}
