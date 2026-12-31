import { FieldControl } from "@ui-sdk/solid/field";
import {
  DEFAULT_THINKING_LEVEL,
  type Model,
  type ModelSettings,
  type ThinkingLevel,
  thinkingLevelSchema,
} from "contract";
import { For, Show, createMemo, createSignal } from "solid-js";
import * as z from "zod/mini";

import { Button } from "~/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxTrigger,
} from "~/components/ui/combobox";
import { NativeSelect } from "~/components/ui/native-select";

import { fieldText } from "../form.ts";
import { isSameModel, modelText, offeredAs, useModels } from "../models.ts";
import { Field } from "./Field.tsx";
import { ModelName, ModelStanding, NoModels } from "./Model.tsx";

/** The choice that names no model, so the Batch takes the Organization's default. */
const THE_DEFAULT: Model = { provider: "", modelId: "" };

/**
 * The model and thinking level `data` holds under `names`, each absent where the form leaves it to
 * the hub: the default model, and the level that goes with the model.
 */
export function modelSettingsIn(
  data: FormData,
  names: { model: string; thinkingLevel: string },
): { model?: Model; thinkingLevel?: ThinkingLevel } {
  const model = z.safeDecode(modelText, fieldText(data, names.model));
  const thinkingLevel = z.safeParse(thinkingLevelSchema, data.get(names.thinkingLevel));
  return {
    ...(model.success && { model: model.data }),
    ...(thinkingLevel.success && { thinkingLevel: thinkingLevel.data }),
  };
}

/**
 * The fields that choose a model and how hard it thinks. A form that creates a Batch offers the
 * Organization's default first and sends nothing for it, so the hub applies the default as it
 * stands then; the form that sets the default (`setting`) starts on the one set now.
 */
export function ModelFields(props: {
  /** The names of the two controls, under which the form holds their values. */
  names: { model: string; thinkingLevel: string };
  pending: boolean;
  /** The refusal of the field `name`, if any. */
  refused: (name: string) => string | undefined;
  /** Present in the form that sets the default: the one set now, or null for none. */
  setting?: { current: ModelSettings | null };
}) {
  const read = useModels();
  const offered = () => read.held()?.models ?? [];
  const organizationDefault = () => read.held()?.defaultModel ?? null;
  // Until the models are read, a form that names none still takes the default, if there is one.
  const takesDefault = () => !props.setting && read.held()?.defaultModel !== null;
  // What the member chose; until then, the default where there is one to take, or the one set now.
  // It stays as chosen while the lists change under it.
  const [picked, setPicked] = createSignal<Model | null>();
  const choice = createMemo(() => {
    const own = picked();
    if (own !== undefined) return own;
    if (props.setting) return props.setting.current;
    return takesDefault() ? THE_DEFAULT : null;
  });
  // The model the choice comes to: the default's own for the default.
  const model = () => (choice() === THE_DEFAULT ? organizationDefault() : choice());
  const byProvider = createMemo(() => Map.groupBy(offered(), (each) => each.provider));
  // What the hub gives a Batch that names no level: the default's own with the default model,
  // and otherwise the same for every model.
  const startingLevel = () =>
    props.setting && (props.setting.current?.thinkingLevel ?? DEFAULT_THINKING_LEVEL);
  const unsetLevel = () =>
    (choice() === THE_DEFAULT ? organizationDefault()?.thinkingLevel : undefined) ??
    DEFAULT_THINKING_LEVEL;
  const [button, setButton] = createSignal<HTMLButtonElement | null>(null);
  const [query, setQuery] = createSignal("");
  const refusal = () => props.refused(props.names.model);
  return (
    <>
      <Field label="Model" error={refusal()}>
        <Show
          when={offered().length > 0 || !read.held()}
          fallback={
            // Without a model to choose, the way to one stands in for the control. A refusal of the
            // form takes its place, so the field never says two things.
            <Show when={!refusal()}>
              <p>
                <NoModels />
              </p>
            </Show>
          }
        >
          <Combobox<Model>
            name={props.names.model}
            value={choice()}
            onValueChange={setPicked}
            itemToValue={(item) => (item === THE_DEFAULT ? "" : z.encode(modelText, item))}
            itemToLabel={(item) => (item === THE_DEFAULT ? "Default" : item.modelId)}
            isItemEqualToValue={isSameModel}
            // Setting the default sends a model, which the browser asks for; a Batch without one is
            // refused by the hub, whose words say why at the field.
            required={props.setting !== undefined}
            readOnly={props.pending}
            autoHighlight="always"
            presentation="auto"
            query={query()}
            onQueryChange={setQuery}
            onOpenChange={(open) => open && setQuery("")}
            onOpenChangeComplete={(open) => {
              // Another field that was clicked keeps the focus.
              if (!open && document.activeElement === document.body) button()?.focus();
            }}
          >
            <ComboboxTrigger
              ref={setButton}
              // The field names it, which a label of its own would stop.
              aria-label={undefined}
              render={(part) => (
                <Button
                  {...part}
                  variant="outline"
                  // A model's ID can be longer than a phone is wide, and its end tells two apart, so
                  // the button grows to a second line where a Button would cut its words off.
                  class="h-auto min-h-8 w-full flex-wrap justify-start gap-x-2 py-1 font-normal whitespace-normal"
                />
              )}
            >
              <Show
                when={choice()}
                keyed
                fallback={<span class="text-muted-foreground">Choose a model</span>}
              >
                {(current) => (
                  <>
                    <Show when={current === THE_DEFAULT}>Default </Show>
                    <Show when={model()} keyed>
                      {(shown) => (
                        <>
                          <span
                            class={current === THE_DEFAULT ? "text-muted-foreground" : undefined}
                          >
                            <ModelName model={shown} />
                          </span>{" "}
                          <span class="flex items-center gap-2 text-xs">
                            <ModelStanding standing={offeredAs(offered(), shown)} />
                          </span>
                        </>
                      )}
                    </Show>
                  </>
                )}
              </Show>
            </ComboboxTrigger>
            <ComboboxContent anchor={button()}>
              <ComboboxInput
                autofocus
                showTrigger={false}
                placeholder="Search"
                aria-label="Search"
                // In a sheet UI SDK moves the input into the sheet's header, and the group Solid UI
                // draws around it would stay behind as an empty box.
                class="in-data-[presentation=sheet]:hidden"
              />
              <ComboboxEmpty>
                {read.query.isError && !read.held()
                  ? "The models could not be read."
                  : "No model matches."}
              </ComboboxEmpty>
              <ComboboxList>
                <Show when={takesDefault() && organizationDefault()} keyed>
                  {(taken) => (
                    <ComboboxItem
                      value={THE_DEFAULT}
                      label="Default"
                      keywords={[taken.modelId, taken.provider]}
                    >
                      Default
                      <span class="text-muted-foreground">
                        <ModelName model={taken} />
                      </span>
                      <span class="ms-auto flex items-center gap-2 text-xs">
                        <ModelStanding standing={offeredAs(offered(), taken)} />
                      </span>
                    </ComboboxItem>
                  )}
                </Show>
                <For each={[...byProvider()]}>
                  {([provider, models]) => (
                    <ComboboxGroup>
                      <ComboboxLabel class="font-mono">{provider}</ComboboxLabel>
                      <For each={models}>
                        {(item) => (
                          <ComboboxItem value={item} label={item.modelId} keywords={[provider]}>
                            <span class="font-mono wrap-anywhere">{item.modelId}</span>
                            <span class="ms-auto flex items-center gap-2 text-xs">
                              <ModelStanding standing={item} />
                            </span>
                          </ComboboxItem>
                        )}
                      </For>
                    </ComboboxGroup>
                  )}
                </For>
              </ComboboxList>
            </ComboboxContent>
          </Combobox>
        </Show>
      </Field>
      <Field label="Thinking" error={props.refused(props.names.thinkingLevel)}>
        <FieldControl
          render={(part) => <NativeSelect {...part} class="w-full" />}
          name={props.names.thinkingLevel}
        >
          <Show when={!props.setting}>
            <option value="">Default ({unsetLevel()})</option>
          </Show>
          <For each={thinkingLevelSchema.options}>
            {(level) => (
              <option value={level} defaultSelected={level === startingLevel()}>
                {level}
              </option>
            )}
          </For>
        </FieldControl>
      </Field>
    </>
  );
}
