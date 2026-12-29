import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query";
import { DialogTrigger, createDialogController } from "@ui-sdk/solid/dialog";
import { FieldControl } from "@ui-sdk/solid/field";
import { Show } from "solid-js";

import { buttonVariants } from "~/components/ui/button";
import { inputClass } from "~/components/ui/input";

import { hubFailureDetail } from "../api-client.ts";
import { fieldText, formRefusal } from "../form.ts";
import { TIME_SECONDS_ZONED, USD_BUDGET, UTC_DAY, plural } from "../format.ts";
import { orpc } from "../query.ts";
import { FailedReadNotice } from "./FailedReadNotice.tsx";
import { Field } from "./Field.tsx";
import { FormDialog } from "./FormDialog.tsx";

export function spendLimitOptions() {
  return orpc.usage.getSpendLimit.queryOptions({ input: {} });
}

/** The Organization's monthly spend limit, what counts against it now, and the form that sets it. */
export function SpendLimit() {
  const queryClient = useQueryClient();
  const query = useQuery(spendLimitOptions);
  const setting = useMutation(() =>
    orpc.usage.setSpendLimit.mutationOptions({
      onSuccess: (limit) => {
        queryClient.setQueryData(spendLimitOptions().queryKey, limit);
        // Jobs that waited for the limit, or now do, say so where they are shown.
        void queryClient.invalidateQueries({ queryKey: orpc.jobs.key() });
      },
    }),
  );
  const controller = createDialogController();
  const limited = () => query.data.monthlyUsd !== null;
  let shown: HTMLElement | undefined;
  return (
    <section class="notice-flow mb-4 border-b pb-3" aria-label="Monthly spend limit">
      <p
        ref={(el) => {
          shown = el;
        }}
        tabindex={-1}
      >
        <Show when={query.data.monthlyUsd} keyed fallback="No monthly spend limit.">
          {(monthlyUsd) => (
            <>
              Monthly spend limit {USD_BUDGET.format(monthlyUsd)} USD:{" "}
              {USD_BUDGET.format(query.data.spentUsd)} spent and{" "}
              {USD_BUDGET.format(query.data.reservedUsd)} set aside for running jobs. Resets on{" "}
              {UTC_DAY.format(query.data.resetsAt)} (UTC).
            </>
          )}
        </Show>
      </p>
      <Show when={query.data.jobsWaiting > 0}>
        <p>
          {query.data.jobsWaiting} {plural(query.data.jobsWaiting, "job waits", "jobs wait")} for
          the limit. A job starts once its whole model budget fits, so a lower budget lets more jobs
          run at once.
        </p>
      </Show>
      <Show when={query.isError}>
        <FailedReadNotice
          what="The spend limit"
          detail={hubFailureDetail(query.error)}
          failedAt={query.errorUpdatedAt}
          readAt={query.dataUpdatedAt}
          format={TIME_SECONDS_ZONED}
        />
      </Show>
      <DialogTrigger
        controller={controller}
        class={buttonVariants({ variant: "outline", class: "mt-2" })}
      >
        {limited() ? "Change the limit" : "Set a limit"}
      </DialogTrigger>
      <FormDialog
        controller={controller}
        heading={() => "Monthly spend limit"}
        confirm="Save the limit"
        refusal={(error) => formRefusal(error, { monthlyUsd: ["monthlyUsd"] })}
        send={async (form) => {
          const entered = fieldText(new FormData(form), "monthlyUsd");
          await setting.mutate({ monthlyUsd: entered === "" ? null : Number(entered) });
        }}
        notice={() => shown}
      >
        {(fields) => (
          <Field
            label="Limit for each month"
            unit="USD"
            hint="Once it is reached, running jobs finish and queued jobs wait. Leave it empty for no limit."
            error={fields.refused("monthlyUsd")}
          >
            <FieldControl
              class={inputClass}
              name="monthlyUsd"
              type="number"
              min="0"
              step="any"
              defaultValue={query.data.monthlyUsd ?? ""}
              readonly={fields.pending()}
            />
          </Field>
        )}
      </FormDialog>
    </section>
  );
}
