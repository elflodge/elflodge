import { type Expression, expressionBuilder, sql, type SqlBool } from "kysely";

import { greatest } from "./db/database.ts";
import type { Database, JobProgressRow, JobRow } from "./db/types.ts";

// The Organization's monthly spend limit (ADR 0054). A job is placed only while its whole budget
// fits under it, beside what the month has cost and what placed jobs may still cost. A deployment
// serves one Organization, so its settings are the table's only row.

/** The first instant of the UTC month, by the database's clock, which dates Usage records too. */
export const startOfMonth = sql<Date>`date_trunc('month', now(), 'UTC')`;

/**
 * What the Organization has spent this month: its Usage records', and what unfinished jobs have cost
 * since their last record, whichever month that was in.
 */
export function spentThisMonth() {
  const eb = expressionBuilder<Database>();
  // Kysely does not parenthesise an operand, so a sum subtracted from the limit brings its own.
  return eb.parens(
    eb.fn.coalesce(
      eb
        .selectFrom("usageRecord")
        .select((agg) => agg.fn.sum<number>("costUsd").as("costUsd"))
        .where("recordedAt", ">=", startOfMonth),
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
        .where("unfinished.runnerId", "is not", null),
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

/** Whether what a job may still cost is more than the limit leaves; false without a limit. */
export function exceedsLimitLeft(jobBudgetLeft: Expression<number>): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  return eb.fn.coalesce(eb(jobBudgetLeft, ">", limitLeft()), eb.lit(false));
}

/**
 * Whether a job may still cost more than the whole limit, so it never fits and must not hold up the
 * queue; false without a limit. Placement asks this of every queued job it walks past, so the limit
 * is read once for all, and `costUsd` only for a job whose budget is above it.
 */
export function exceedsWholeLimit(
  modelBudgetUsd: Expression<JobRow["modelBudgetUsd"]>,
  costUsd: Expression<JobProgressRow["costUsd"]>,
): Expression<SqlBool> {
  const eb = expressionBuilder<Database>();
  const limit = eb.selectFrom("organizationSettings").select("monthlySpendLimitUsd").$asScalar();
  const above = (usd: Expression<number>) => eb.fn.coalesce(eb(usd, ">", limit), eb.lit(false));
  return eb.and([above(modelBudgetUsd), above(budgetLeft(modelBudgetUsd, costUsd))]);
}
