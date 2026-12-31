import { useMutation, useQueryClient } from "@tanstack/solid-query";
import { DialogTrigger, createDialogController } from "@ui-sdk/solid/dialog";
import { type Models, thinkingLevelSchema } from "contract";
import { Show, flush } from "solid-js";
import * as z from "zod/mini";

import { buttonVariants } from "~/components/ui/button";

import { fieldText } from "../form.ts";
import { modelText, offeredAs } from "../models.ts";
import { orpc } from "../query.ts";
import { FormDialog } from "./FormDialog.tsx";
import { ModelName, ModelStanding, NoModels } from "./Model.tsx";
import { ModelFields } from "./ModelFields.tsx";

const names = { model: "model", thinkingLevel: "thinkingLevel" };

/**
 * The Organization's default model, which a new Batch that names none runs on. Every member sees it;
 * `canSet` adds the form that sets it, for the owners and admins the hub lets.
 */
export function DefaultModel(props: { models: Models; canSet: boolean }) {
  const queryClient = useQueryClient();
  const setting = useMutation(() =>
    orpc.models.setDefault.mutationOptions({
      onSuccess: async (models) => {
        const queryKey = orpc.models.list.queryKey();
        await queryClient.cancelQueries({ queryKey, exact: true });
        queryClient.setQueryData(queryKey, models);
      },
    }),
  );
  const choosable = () => props.models.models.length > 0;
  const controller = createDialogController();
  let shown: HTMLElement | undefined;
  return (
    <section class="mt-4 space-y-2" aria-labelledby="default-model">
      <h2 id="default-model">Default model</h2>
      <p
        ref={(element) => {
          shown = element;
        }}
        tabindex={-1}
        class="flex flex-wrap items-center gap-x-2 gap-y-1"
      >
        <Show when={props.models.defaultModel} keyed>
          {(model) => (
            <>
              <span>
                <ModelName model={model} />
              </span>
              <span>
                <span class="unit">thinking</span> {model.thinkingLevel}
              </span>
            </>
          )}
        </Show>
        <Show
          // To someone who could set it while no Runner offers a model, the way to one to choose
          // says all there is to say: in place of "None set.", or of the default's standing.
          when={!props.canSet || choosable()}
          fallback={
            <span>
              <NoModels />
            </span>
          }
        >
          <Show when={props.models.defaultModel} keyed fallback="None set.">
            {(model) => <ModelStanding standing={offeredAs(props.models.models, model)} />}
          </Show>
        </Show>
      </p>
      <Show when={props.canSet && choosable()}>
        <DialogTrigger controller={controller} class={buttonVariants({ variant: "outline" })}>
          {props.models.defaultModel ? "Change the default" : "Set a default"}
        </DialogTrigger>
      </Show>
      <FormDialog
        controller={controller}
        heading={() => "Default model"}
        confirm="Save the default"
        send={async (form) => {
          const data = new FormData(form);
          // Both controls hold a value: the browser asks for a model, and Thinking starts on one.
          await setting.mutate({
            ...z.decode(modelText, fieldText(data, names.model)),
            thinkingLevel: z.parse(thinkingLevelSchema, data.get(names.thinkingLevel)),
          });
          // The new default is on the page before the dialog closes and focus moves to it.
          flush();
        }}
        notice={() => shown}
      >
        {(fields) => (
          <ModelFields
            names={names}
            pending={fields.pending()}
            refused={fields.refused}
            setting={{ current: props.models.defaultModel }}
          />
        )}
      </FormDialog>
    </section>
  );
}
