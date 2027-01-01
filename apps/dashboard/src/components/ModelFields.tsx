import { type Model, type Models, type ThinkingLevel, thinkingLevelSchema } from "contract";
import { For, Show, createMemo, createSignal } from "solid-js";
import * as z from "zod/mini";

import {
  Select,
  SelectContent,
  SelectEmpty,
  SelectGroup,
  SelectInput,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { cn } from "~/lib/utils";

import { fieldText } from "../form.ts";
import { isSameModel, modelText, offeredAs, useModels } from "../models.ts";
import { Field } from "./Field.tsx";
import { ModelName, ModelStanding, NoModels } from "./Model.tsx";

/**
 * For a Select's trigger, what the other fields of the form have and Solid UI's does not: full
 * width, the touch height, the focus ring on a refused field, which its red ring would hide, an
 * outline in forced colours, where a ring is not drawn, and the muted ground while read-only.
 */
const TRIGGER =
  "w-full touch:min-h-11 focus-visible:outline-hidden aria-invalid:focus-visible:border-ring aria-invalid:focus-visible:ring-ring/50 data-readonly:bg-muted dark:data-readonly:bg-muted";

/**
 * For a Select's item: the touch height, and in forced colours an outline on the highlighted one
 * alone, where Solid UI's gives every item the same.
 */
const ITEM = "touch:min-h-11 not-data-highlighted:outline-none";

/**
 * For an item of the Model list: its text wraps, where Solid UI's keeps to one line, so a long
 * model ID stays inside a phone's sheet.
 */
const WRAPPING_ITEM = cn(
  ITEM,
  "*:data-[slot=select-item-text]:flex-wrap *:data-[slot=select-item-text]:whitespace-normal",
);

/**
 * For the search box: no ring while it has the focus, as in Solid UI's Combobox, since the
 * highlighted item shows where the keyboard is. Solid UI's Select draws two, one inside the other.
 * And the touch height, for which `SEARCHED` makes the popup taller.
 */
const SEARCH =
  "touch:min-h-11 touch:[&_input]:h-10.5 has-[[data-ui=input-group-control]:focus-visible]:border-input/30 has-[[data-ui=input-group-control]:focus-visible]:ring-0 [&_input]:focus-visible:ring-0";

/**
 * For the popup with the search box. Solid UI fills the box with the field edge's colour, which the
 * dashboard darkens in the light theme: the placeholder would fall below 4.5:1 there, and the box
 * look read-only. Solid UI also leaves the list the height that a 32px box does, so the 12px more of
 * the touch height are added to the popup and taken from the room it may fill.
 */
const SEARCHED =
  "*:data-[slot=input-group]:bg-muted/50 touch:max-h-75 touch:[--list-height:calc(var(--available-height)---spacing(3))]";

/** The choice that names no model, so the Batch takes the Organization's default. */
const THE_DEFAULT: Model = { provider: "", modelId: "" };

/**
 * The model and thinking level `data` holds under `names`, each absent where the form leaves it to
 * the hub: the default model, and the level that goes with the model.
 */
export function modelSettingsIn(
  data: FormData,
  names: { model: string; thinkingLevel: string },
): { model: Model | undefined; thinkingLevel: ThinkingLevel | undefined } {
  return {
    model: z.safeDecode(modelText, fieldText(data, names.model)).data,
    thinkingLevel: z.safeParse(thinkingLevelSchema, data.get(names.thinkingLevel)).data,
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
  setting?: { current: Models["defaultModel"] };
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
  // Whether the member named a model, which choosing the default is not.
  const named = () => {
    const own = picked();
    return own != null && own !== THE_DEFAULT;
  };
  // The model the choice comes to: the default's own for the default.
  const modelOf = (chosen: Model | null) =>
    chosen === THE_DEFAULT ? organizationDefault() : chosen;
  const model = () => modelOf(choice());
  const standingOf = (chosen: Model | null) => {
    const comesTo = modelOf(chosen);
    return comesTo ? offeredAs(offered(), comesTo) : undefined;
  };
  const standing = createMemo(() => standingOf(choice()));
  // The level likewise: the member's, or until then the one the form starts on, the one set with the
  // default in the form that sets it, so that an untouched form follows a default set meanwhile
  // whole. Empty for none named.
  const [pickedLevel, setPickedLevel] = createSignal<ThinkingLevel | "">();
  const chosenLevel = () => {
    const own = pickedLevel();
    if (own !== undefined) return own;
    return props.setting?.current?.thinkingLevel ?? "";
  };
  // The level shown stays with the model chosen beside it, whatever default is set meanwhile, but
  // one the model lacks, which the hub would refuse, goes back to the default one.
  const pickModel = (next: Model | null) => {
    setPicked(next);
    const levels = standingOf(next)?.thinkingLevels;
    const level = chosenLevel();
    setPickedLevel(level && levels && !levels.includes(level) ? "" : level);
  };
  const byProvider = createMemo(() => Map.groupBy(offered(), (each) => each.provider));
  // What the hub gives a Batch that names no level: the one set with the default model, if the
  // choice is that, or else the model's own, known while a Runner offers it.
  const setWithDefault = () =>
    choice() === THE_DEFAULT ? organizationDefault()?.thinkingLevel : undefined;
  const defaultLevel = () => {
    const level = setWithDefault() ?? standing()?.defaultThinkingLevel;
    return level ? `Default (${level})` : "Default";
  };
  // Until the models are read, the list is loading them or has failed to.
  const listStatus = () => {
    if (read.held()) return "idle";
    return read.query.isError ? "error" : "loading";
  };
  // What the open list says with nothing in it.
  const noneListed = () => {
    if (listStatus() === "loading") return "Loading the models";
    if (listStatus() === "error") return "The models could not be read.";
    return offered().length > 0 ? "No model matches." : "No models";
  };
  const refusal = () => props.refused(props.names.model);
  return (
    <>
      <Field label="Model" error={refusal()}>
        <Show
          // The control stays with a model named in it, which a send repeats whatever the Runners
          // offer by then, and in the form that sets the default, which the browser keeps from
          // sending without a model.
          when={props.setting || named() || offered().length > 0 || !read.held()}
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
          {/* A block of its own, so that the browser's message for a missing model stands under the
              control: UI SDK shows it at the control's hidden input, left where the flow puts it,
              which directly in the Field, a flex column, is the field's top corner, over the
              control in Firefox. */}
          <div>
            <Select<Model>
              name={props.names.model}
              value={choice()}
              onValueChange={pickModel}
              itemToValue={(item) => (item === THE_DEFAULT ? "" : z.encode(modelText, item))}
              isItemEqualToValue={isSameModel}
              // Setting the default sends a model, which the browser asks for; a Batch without one is
              // refused by the hub, whose words say why at the field.
              required={props.setting !== undefined}
              readOnly={props.pending}
              presentation="auto"
              status={listStatus()}
            >
              <SelectTrigger
                // A model's ID can be longer than a phone is wide, and its end tells two apart, so the
                // value takes a second line where the trigger would cut it off.
                class={cn(
                  TRIGGER,
                  "min-h-8 py-1 whitespace-normal data-[size=default]:h-auto *:data-[slot=select-value]:line-clamp-none",
                )}
              >
                <SelectValue>
                  {() => (
                    <Show when={choice()} keyed fallback="Choose a model">
                      {(current) => (
                        <span class="flex flex-wrap items-center gap-x-2">
                          <Show when={current === THE_DEFAULT}>Default</Show>
                          <Show when={model()} keyed>
                            {(shown) => (
                              <>
                                <span
                                  class={
                                    current === THE_DEFAULT ? "text-muted-foreground" : undefined
                                  }
                                >
                                  <ModelName model={shown} />
                                </span>
                                <span class="flex items-center gap-2 text-xs">
                                  <ModelStanding
                                    standing={standing()}
                                    thinkingLevel={chosenLevel() || setWithDefault()}
                                  />
                                </span>
                              </>
                            )}
                          </Show>
                        </span>
                      )}
                    </Show>
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectContent
                align="start"
                class={SEARCHED}
                search={
                  <>
                    <SelectInput class={SEARCH} placeholder="Search" aria-label="Search" />
                    <SelectEmpty>{noneListed()}</SelectEmpty>
                  </>
                }
              >
                <Show when={takesDefault() && organizationDefault()} keyed>
                  {(taken) => (
                    // In a group, as the models are, so the rows share an edge. Found by its
                    // model's name and provider too.
                    <SelectGroup>
                      <SelectItem
                        value={THE_DEFAULT}
                        label={`Default ${taken.modelId} ${taken.provider}`}
                        class={WRAPPING_ITEM}
                      >
                        Default
                        <span class="text-muted-foreground">
                          <ModelName model={taken} />
                        </span>
                        <span class="ms-auto flex items-center gap-2 text-xs empty:hidden">
                          <ModelStanding
                            standing={offeredAs(offered(), taken)}
                            thinkingLevel={taken.thinkingLevel}
                          />
                        </span>
                      </SelectItem>
                    </SelectGroup>
                  )}
                </Show>
                <For each={[...byProvider()]}>
                  {([provider, models]) => (
                    <SelectGroup>
                      <SelectLabel class="font-mono">{provider}</SelectLabel>
                      <For each={models}>
                        {(item) => (
                          // The label is what a search reads, so a provider's name finds its models.
                          <SelectItem
                            value={item}
                            label={`${item.modelId} ${provider}`}
                            class={WRAPPING_ITEM}
                          >
                            <span class="font-mono wrap-anywhere">{item.modelId}</span>
                            {/* Hidden while empty, or it would take a line under a wrapped ID. */}
                            <span class="ms-auto flex items-center gap-2 text-xs empty:hidden">
                              <ModelStanding standing={item} />
                            </span>
                          </SelectItem>
                        )}
                      </For>
                    </SelectGroup>
                  )}
                </For>
              </SelectContent>
            </Select>
          </div>
        </Show>
      </Field>
      <Field label="Thinking" error={props.refused(props.names.thinkingLevel)}>
        <Select<ThinkingLevel | "">
          name={props.names.thinkingLevel}
          value={chosenLevel()}
          onValueChange={(next) => setPickedLevel(next ?? "")}
          readOnly={props.pending}
          presentation="auto"
        >
          <SelectTrigger class={TRIGGER}>
            {/* A level is its own name; the default's words change when the models arrive. */}
            <SelectValue>{(state) => state.value || defaultLevel()}</SelectValue>
          </SelectTrigger>
          <SelectContent align="start">
            <SelectItem value="" class={ITEM}>
              {defaultLevel()}
            </SelectItem>
            <For each={standing()?.thinkingLevels}>
              {(level) => (
                <SelectItem value={level} class={ITEM}>
                  {level}
                </SelectItem>
              )}
            </For>
          </SelectContent>
        </Select>
      </Field>
    </>
  );
}
