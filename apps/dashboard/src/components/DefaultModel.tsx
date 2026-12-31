import { useMutation, useQueryClient } from "@tanstack/solid-query";
import { DialogTrigger, createDialogController } from "@ui-sdk/solid/dialog";
import { DEFAULT_THINKING_LEVEL, type Models } from "contract";
import { Show, flush } from "solid-js";

import { buttonVariants } from "~/components/ui/button";

import { formRefusal } from "../form.ts";
import { offeredAs } from "../models.ts";
import { orpc } from "../query.ts";
import { FormDialog } from "./FormDialog.tsx";
import { ModelName, ModelStanding, NoModels } from "./Model.tsx";
import { ModelFields, modelSettingsIn } from "./ModelFields.tsx";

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
        <Show
          when={props.models.defaultModel}
          keyed
          // One sentence either way: to someone who could set it, the way to a model to choose.
          fallback={
            props.canSet && !choosable() ? (
              <span>
                <NoModels />
              </span>
            ) : (
              "None set."
            )
          }
        >
          {(model) => (
            <>
              <span>
                <ModelName model={model} />
              </span>
              <span>
                <span class="unit">thinking</span> {model.thinkingLevel}
              </span>
              <ModelStanding standing={offeredAs(props.models.models, model)} />
            </>
          )}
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
        refusal={(error) =>
          formRefusal(error, {
            [names.model]: ["provider", "modelId"],
            [names.thinkingLevel]: ["thinkingLevel"],
          })
        }
        send={async (form) => {
          const { model, thinkingLevel = DEFAULT_THINKING_LEVEL } = modelSettingsIn(
            new FormData(form),
            names,
          );
          // The browser refuses the form without a model, so there is one unless the last Runner
          // went while the dialog was open, when the field says what to do.
          if (!model) return false;
          await setting.mutate({ ...model, thinkingLevel });
          // The new default is on the page before the dialog closes and focus moves to it.
          flush();
          return undefined;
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
