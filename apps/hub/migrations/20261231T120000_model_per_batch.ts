import { type Kysely, sql } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  const schema = db.schema.withSchema("elflodge");
  // Pi's levels for a model (`MODEL_THINKING_LEVELS`), which the API takes: a Pi release that adds
  // one no longer type-checks against this enum, and needs a migration that adds it here.
  await schema
    .createType("thinkingLevel")
    .asEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"])
    .execute();
  // The model every job of the Batch runs on, by Pi's names, and how hard it thinks, fixed as the
  // Batch is created. All null for a Batch created before Batches had a model, whose jobs ran on
  // their Runner's: one that has started carries on there, on the model its journal names, and no
  // Runner takes the others. The previous release, while it still runs against this schema, creates
  // such a Batch too. Its caller sees why its jobs wait, and creates it again.
  await schema
    .alterTable("batch")
    .addColumn("modelProvider", "text")
    .addColumn("modelId", "text")
    .addColumn("thinkingLevel", sql`elflodge."thinkingLevel"`)
    .execute();
  await schema
    .alterTable("batch")
    .addCheckConstraint(
      "batch_model_check",
      sql`num_nulls("modelProvider", "modelId", "thinkingLevel") in (0, 3)`,
    )
    .execute();
  // The model a new Batch takes when its creation names none. All null while the Organization has
  // no default.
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
      sql`num_nulls("defaultModelProvider", "defaultModelId", "defaultThinkingLevel") in (0, 3)`,
    )
    .execute();
  // The models the Runner offers, as `{ provider: [modelId] }`, replaced whole by each report of
  // them. None until a Runner reports some, as one of the previous release never does.
  await schema
    .alterTable("runner")
    .addColumn("availableModels", "jsonb", (col) => col.notNull().defaultTo(sql`'{}'::jsonb`))
    .execute();
}
