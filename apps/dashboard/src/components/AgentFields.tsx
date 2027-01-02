import type { JSX } from "@solidjs/web";
import { Field as UIField, FieldControl } from "@ui-sdk/solid/field";
import { SECRET_VARIABLE_PATTERN, asError } from "contract";
import { For, Show, createMemo, createSignal, flush } from "solid-js";

import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";

import type { DraftAgent } from "../batch-draft.ts";
import { duration } from "../duration.ts";
import { fieldText } from "../form.ts";
import { USD_THRESHOLD, formatCount } from "../format.ts";
import { useJobLimits } from "../job-limits.ts";
import { useSecrets } from "../secrets.ts";
import { Field, FieldGroup, RefusalDescription } from "./Field.tsx";
import { ModelFields, modelSettingsIn } from "./ModelFields.tsx";

/** The names of the agent's fields, which are the paths of the creation's input they edit. */
export const agentFields = {
  instructions: "agent[instructions]",
  outputSchema: "agent[outputContract][schema]",
  model: "agent[model]",
  thinkingLevel: "agent[thinkingLevel]",
  modelBudgetUsd: "agent[modelBudgetUsd]",
  runTimeoutSeconds: "agent[runTimeoutSeconds]",
  secrets: "agent[secrets]",
} as const;

/**
 * Each agent field, as `formRefusal` takes its controls. Both the hub and the contract's check
 * locate a bad Output schema at the schema itself.
 */
export const agentControls = Object.fromEntries(
  Object.values(agentFields).map((name) => [name, [name]]),
);

const startingSchema = `{
  "type": "object",
  "properties": {
    "answer": { "type": "string" }
  },
  "required": ["answer"]
}`;

/**
 * The figure a number control holds, read as the browser reads it, so every spelling it accepts,
 * such as `.5` or `1e3`, counts. Empty is NaN: the browser refuses to submit other text.
 */
export function figureIn(form: HTMLFormElement, name: string) {
  const control = form.elements.namedItem(name);
  if (!(control instanceof HTMLInputElement) || Number.isNaN(control.valueAsNumber))
    return undefined;
  return control.valueAsNumber;
}

/**
 * The agent `form`'s fields give, read from `data`, a snapshot of it, with its Output schema parsed.
 * `controls` are those of its Secrets' variables, as `formRefusal` takes them.
 * When the schema's text is not JSON, `schemaRefusal` says why, and the agent holds the text as
 * typed, which is what it would send.
 */
export function agentOf(
  form: HTMLFormElement,
  data: FormData,
): {
  agent: DraftAgent;
  controls: Record<string, string[]>;
  schemaRefusal?: string;
} {
  const { secrets, controls } = secretsIn(data);
  const text = fieldText(data, agentFields.outputSchema);
  let schema: unknown = text;
  let schemaRefusal: string | undefined;
  try {
    schema = JSON.parse(text);
  } catch (error) {
    schemaRefusal = `Not valid JSON: ${asError(error).message}`;
  }
  return {
    agent: {
      instructions: fieldText(data, agentFields.instructions) || undefined,
      outputContract: { schema },
      ...modelSettingsIn(data, agentFields),
      modelBudgetUsd: figureIn(form, agentFields.modelBudgetUsd),
      runTimeoutSeconds: figureIn(form, agentFields.runTimeoutSeconds),
      secrets,
    },
    controls,
    schemaRefusal,
  };
}

/** The control of the variable jobs find the Secret `name` under. */
const variableName = (name: string) => `${agentFields.secrets}[${name}]`;

/** The chosen Secrets by variable, or undefined for none, and the control of each one's variable. */
function secretsIn(data: FormData) {
  const secrets: Record<string, string> = {};
  const controls: Record<string, string[]> = {};
  for (const name of data.getAll(agentFields.secrets).map(String)) {
    const variable = fieldText(data, variableName(name));
    secrets[variable] = name;
    controls[variableName(name)] = [`${agentFields.secrets}[${variable}]`];
  }
  return { secrets: Object.keys(secrets).length ? secrets : undefined, controls };
}

/**
 * The Secrets jobs may use, a checkbox each, and for one chosen the variable jobs find it under. Two
 * of one variable cannot both be sent, so the browser's own validation refuses the later one. An
 * Organization without any Secret sees nothing of them.
 */
function SecretsField(props: {
  refused: (name: string) => string | undefined;
  pending: boolean;
  whose: string;
}) {
  const secrets = useSecrets();
  const [chosen, setChosen] = createSignal<readonly string[]>([]);
  // One chosen and then deleted stays, so the hub refuses it rather than the job running without it.
  const names = createMemo(() => [
    ...new Set([...(secrets.held() ?? []).map(({ name }) => name), ...chosen()]),
  ]);
  let list: HTMLDivElement | undefined;
  function markRepeatedVariables() {
    const seen = new Set<string>();
    for (const input of list?.querySelectorAll<HTMLInputElement>("input[data-variable]") ?? []) {
      const repeated = input.value !== "" && seen.has(input.value);
      input.setCustomValidity(repeated ? "Another Secret has this variable" : "");
      seen.add(input.value);
    }
  }
  const error = () => props.refused(agentFields.secrets);
  return (
    <Show when={names().length || secrets.query.isError || error()}>
      <FieldGroup
        name={agentFields.secrets}
        label="Secrets"
        hint={
          secrets.held()
            ? `Optional. Credentials ${props.whose} programs may use, each in the environment variable beside it.`
            : "The Secrets could not be read."
        }
        error={error()}
      >
        <div
          class="flex flex-wrap gap-x-4 gap-y-1"
          ref={(element) => {
            list = element;
          }}
          onInput={markRepeatedVariables}
        >
          <For each={names()}>
            {(name) => {
              const isChosen = () => chosen().includes(name);
              const refusal = () => props.refused(variableName(name));
              return (
                <div class={["flex flex-wrap items-center gap-x-3", { "basis-full": isChosen() }]}>
                  <label class="check">
                    <input
                      type="checkbox"
                      name={agentFields.secrets}
                      value={name}
                      onClick={(event) => {
                        if (props.pending) event.preventDefault();
                      }}
                      onInput={(event) => {
                        const { checked } = event.currentTarget;
                        setChosen((others) =>
                          checked ? [...others, name] : others.filter((other) => other !== name),
                        );
                        // Its variable is in the form before the form's own handlers read it.
                        flush();
                      }}
                    />
                    <span class="font-mono wrap-anywhere">{name}</span>
                  </label>
                  <Show when={isChosen()}>
                    <UIField invalid={refusal() !== undefined} class="min-w-0 space-y-1">
                      <label class="flex items-center gap-2">
                        as
                        <Input
                          name={variableName(name)}
                          aria-label={`Variable of ${name}`}
                          class="font-mono"
                          required
                          pattern={SECRET_VARIABLE_PATTERN.source}
                          title="Capital letters, digits and _, a letter first"
                          autocomplete="off"
                          autocapitalize="characters"
                          spellcheck={false}
                          readonly={props.pending}
                          defaultValue={name}
                          data-variable
                        />
                      </label>
                      <RefusalDescription error={refusal()} />
                    </UIField>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>
      </FieldGroup>
    </Show>
  );
}

function formatSeconds(value: number) {
  return `${formatCount(value)} (${duration(value)})`;
}

/**
 * The agent a job runs, or every job of a Batch: its Instructions, Output schema, model, Secrets,
 * Model budget and Run timeout, with the hub's limits in the hints. Submit a job and Submit a Batch send these alike.
 */
export function AgentFields(props: {
  /** Whose agent it is: one job's, or that of each job of a Batch. */
  of: "job" | "Batch";
  pending: boolean;
  /** The refusal of the field `name`, if any. */
  refused: (name: string) => string | undefined;
  /** Fields between Instructions and the Output schema, such as a job's Input. */
  afterInstructions?: JSX.Element;
  /** Fields between the Output schema and the Model budget: the ID. */
  afterSchema: JSX.Element;
}) {
  const limits = useJobLimits();
  function limitHint(
    limit: { default: number; max: number } | undefined,
    format: (value: number) => string,
  ) {
    if (limit)
      return `Left empty: ${format(limit.default)}, the hub’s default. At most ${format(limit.max)}.`;
    return limits.failed()
      ? "Left empty, the hub’s default applies; the hub’s limits could not be read."
      : "Left empty, the hub’s default applies.";
  }
  // What the words say of the jobs the agent runs: one job, or each of a Batch's.
  const words = () =>
    props.of === "Batch"
      ? { output: "each job’s", input: "each job’s", budget: "USD, each job over its life" }
      : { output: "the job’s", input: "the", budget: "USD, over its life" };
  return (
    <>
      <Field
        label="Instructions"
        hint={`Optional. What the agent is told before ${words().input} input, after its Runner’s own instructions.`}
        error={props.refused(agentFields.instructions)}
      >
        <FieldControl
          // Four rows: a few sentences.
          render={(part) => <Textarea {...part} rows={4} />}
          name={agentFields.instructions}
          readonly={props.pending}
        />
      </Field>
      {props.afterInstructions}
      <Field
        label="Output schema"
        hint={`A JSON Schema ${words().output} Output must match: one value, not a list. A starting schema: one text answer. Replace it with yours.`}
        error={props.refused(agentFields.outputSchema)}
      >
        <FieldControl
          // Ten rows: the starting schema's seven lines and a few more properties.
          render={(part) => <Textarea {...part} rows={10} />}
          class="font-mono"
          name={agentFields.outputSchema}
          required
          spellcheck={false}
          autocapitalize="off"
          readonly={props.pending}
          defaultValue={startingSchema}
        />
      </Field>
      {props.afterSchema}
      <ModelFields names={agentFields} pending={props.pending} refused={props.refused} />
      <SecretsField whose={words().output} pending={props.pending} refused={props.refused} />
      <Field
        label="Model budget"
        unit={words().budget}
        hint={
          <>
            {limitHint(limits.held()?.modelBudgetUsd, (value) => USD_THRESHOLD.format(value))} A
            model call in progress completes, so the cost can end a little over.
          </>
        }
        error={props.refused(agentFields.modelBudgetUsd)}
      >
        <Input
          name={agentFields.modelBudgetUsd}
          type="number"
          min="0"
          step="any"
          readonly={props.pending}
        />
      </Field>
      <Field
        label="Run timeout"
        unit="seconds, each run"
        hint={limitHint(limits.held()?.runTimeoutSeconds, formatSeconds)}
        error={props.refused(agentFields.runTimeoutSeconds)}
      >
        <Input
          name={agentFields.runTimeoutSeconds}
          type="number"
          min="1"
          step="1"
          readonly={props.pending}
        />
      </Field>
    </>
  );
}
