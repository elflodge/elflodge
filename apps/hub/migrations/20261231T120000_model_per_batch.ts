import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // Pi's levels for a model (`MODEL_THINKING_LEVELS`), which the API takes: a Pi release that adds
  // one no longer type-checks against this enum, and needs a migration that adds it here, in Pi's
  // order, which the hub picks a model's default level by.
  await schema
    .createType("thinkingLevel")
    .asEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
    .execute();
  // The model every job of the Batch runs on, by Pi's names, and how hard it thinks, fixed as the
  // Batch is created. The previous release, while it still runs against this schema, gives none of
  // the three, so the Batches it would create are refused.
  await schema
    .alterTable("batch")
    .addColumn("modelProvider", "text")
    .addColumn("modelId", "text")
    .addColumn("thinkingLevel", sql`elflodge."thinkingLevel"`)
    .execute();
  // Until now a Runner's one model was its jobs' model, and the Runner reported it. Every existing
  // Batch gets the model of the Runner seen last, or, when that one reported none, the model
  // `elflodge stack start` gives a new deployment. A model may lack that Runner's level, which Pi
  // then changed unseen: the Batch's unfinished jobs wait or fail, and it has to be created anew.
  await sql`
    update elflodge."batch" set
      "modelProvider" = coalesce("ran"."model" ->> 'provider', 'openrouter'),
      "modelId" = coalesce("ran"."model" ->> 'modelId', 'openrouter/free'),
      "thinkingLevel" = coalesce("ran"."model" ->> 'thinkingLevel', 'medium')::elflodge."thinkingLevel"
    from (
      select (
        select "capabilities" -> 'model' from elflodge."runner" order by "lastSeenAt" desc limit 1
      ) as "model"
    ) as "ran"
  `.execute(db);
  await schema
    .alterTable("batch")
    .alterColumn("modelProvider", (col) => col.setNotNull())
    .alterColumn("modelId", (col) => col.setNotNull())
    .alterColumn("thinkingLevel", (col) => col.setNotNull())
    .execute();
  // The model a new Batch takes when its creation names none. All null until the Organization sets
  // its default. The level alone is null when it was set without one: each new Batch then gets the
  // one the hub picks among those the model has.
  await schema
    .alterTable("organizationSettings")
    .addColumn("defaultModelProvider", "text")
    .addColumn("defaultModelId", "text")
    .addColumn("defaultThinkingLevel", sql`elflodge."thinkingLevel"`)
    .execute();
  await schema
    .alterTable("organizationSettings")
    .addCheckConstraint(
      "organizationSettings_defaultModel_check",
      sql`num_nulls("defaultModelProvider", "defaultModelId") in (0, 2) and ("defaultThinkingLevel" is null or "defaultModelId" is not null)`,
    )
    .execute();
  // The models the Runner offers, each with its thinking levels, as
  // `{ provider: { modelId: [level] } }`, replaced whole by each report of them. None
  // until it reports some.
  await schema
    .alterTable("runner")
    .addColumn("availableModels", "jsonb", (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .execute();
}
