import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query";
import { useRouter } from "@tanstack/solid-router";
import { DialogTrigger, createDialogController } from "@ui-sdk/solid/dialog";
import { FieldControl } from "@ui-sdk/solid/field";
import { type SpendLimit as Limit, problemOf } from "contract";
import { Show, createEffect, createMemo, deep, flush, latest } from "solid-js";

import { Button } from "~/components/ui/button";
import { inputClass } from "~/components/ui/input";

import { hubFailureDetail } from "../api-client.ts";
import { buttonClass } from "../button.ts";
import { fieldText, focusIfLost, formRefusal } from "../form.ts";
import {
  TIME_SECONDS_ZONED,
  USD_BUDGET,
  UTC_DAY,
  formatCount,
  formatUsd,
  plural,
} from "../format.ts";
import { orpc } from "../query.ts";
import { FailedReadNotice } from "./FailedReadNotice.tsx";
import { Field } from "./Field.tsx";
import { FormDialog } from "./FormDialog.tsx";
import { Instant } from "./Instant.tsx";

function spendLimitOptions() {
  return orpc.usage.getSpendLimit.queryOptions({ input: {} });
}

/**
 * The Organization's monthly spend limit, what counts against it now, and the form that sets it. It
 * reads on its own, so neither it nor the usage report waits for the other or fails with it.
 */
export function SpendLimit() {
  const query = useQuery(spendLimitOptions);
  const router = useRouter();
  const refused = () => problemOf(query.error)?.status === 403;
  // As for the report: the figures go while the shell checks what the member may still read.
  createEffect(refused, (lost) => {
    if (lost) void router.invalidate({ filter: (match) => match.routeId === "/_signed-in" });
  });
  // The dialog and its trigger show it, so a read under way must not hold their writes.
  const limit = createMemo(() =>
    query.dataUpdatedAt && !refused() ? latest(() => deep(query.data)) : undefined,
  );
  let section: HTMLElement | undefined;
  return (
    <section
      ref={(el) => {
        section = el;
      }}
      tabindex={-1}
      class="notice-flow mb-4 border-b pb-3"
      aria-label="Monthly spend limit"
    >
      <Show when={query.isError}>
        <FailedReadNotice
          what="The spend limit"
          detail={hubFailureDetail(query.error)}
          failedAt={query.errorUpdatedAt}
          readAt={limit() && query.dataUpdatedAt}
          format={TIME_SECONDS_ZONED}
        />
      </Show>
      <Show
        when={limit()}
        fallback={
          <Show
            // Kept through a retry, which clears the error, so the button keeps the focus.
            when={query.errorUpdateCount > 0}
            fallback={<p role="status">Loading the spend limit</p>}
          >
            <Button
              variant="outline"
              onClick={async () => {
                await query.refetch();
                focusIfLost(section);
              }}
            >
              Try again
            </Button>
          </Show>
        }
      >
        {(shown) => <ShownLimit limit={shown()} />}
      </Show>
    </section>
  );
}

function ShownLimit(props: { limit: Limit }) {
  const queryClient = useQueryClient();
  const setting = useMutation(() =>
    orpc.usage.setSpendLimit.mutationOptions({
      onSuccess: async (limit) => {
        const { queryKey } = spendLimitOptions();
        await queryClient.cancelQueries({ queryKey, exact: true });
        queryClient.setQueryData(queryKey, limit);
      },
    }),
  );
  // Below the smallest amount the page shows, it is nothing: these are floats.
  const left = () => (props.limit.monthlyUsd ?? 0) - props.limit.spentUsd - props.limit.reservedUsd;
  const controller = createDialogController();
  let shown: HTMLElement | undefined;
  return (
    <>
      <p
        ref={(el) => {
          shown = el;
        }}
        tabindex={-1}
      >
        <Show when={props.limit.monthlyUsd} keyed fallback="No monthly spend limit.">
          {(monthlyUsd) => (
            <>
              Monthly spend limit {USD_BUDGET.format(monthlyUsd)} USD:{" "}
              {formatUsd(props.limit.spentUsd)} spent and {formatUsd(props.limit.reservedUsd)} set
              aside for running jobs, est. Resets on{" "}
              <Instant value={props.limit.resetsAt} format={UTC_DAY} /> (UTC).
            </>
          )}
        </Show>
      </p>
      <Show when={props.limit.jobsWaiting > 0}>
        <p>
          {formatCount(props.limit.jobsWaiting)}{" "}
          {plural(props.limit.jobsWaiting, "job waits", "jobs wait")} because{" "}
          {plural(props.limit.jobsWaiting, "its model budget does", "their model budgets do")} not
          fit in what is left. A higher limit lets them start sooner
          <Show when={left() >= 0.0001} fallback=".">
            , and a lower model budget lets more new jobs run at once.
          </Show>
        </p>
      </Show>
      <DialogTrigger
        controller={controller}
        class={buttonClass({ variant: "outline", class: "mt-2" })}
      >
        {props.limit.monthlyUsd === null ? "Set a limit" : "Change the limit"}
      </DialogTrigger>
      <FormDialog
        controller={controller}
        heading={() => "Monthly spend limit"}
        confirm="Save the limit"
        refusal={(error) => formRefusal(error, { monthlyUsd: ["monthlyUsd"] })}
        send={async (form) => {
          const entered = fieldText(new FormData(form), "monthlyUsd");
          await setting.mutate({ monthlyUsd: entered === "" ? null : Number(entered) });
          // The new limit is on the page before the rereads, which would hold it back, start.
          flush();
          // Jobs that waited for the limit, or now do, say so.
          void queryClient.invalidateQueries({ queryKey: orpc.jobs.list.key() });
          void queryClient.invalidateQueries({ queryKey: orpc.jobs.get.key() });
        }}
        notice={() => shown}
      >
        {(fields) => (
          <Field
            label="Limit for each month"
            unit="USD"
            hint="Running jobs finish. A queued job waits while its model budget does not fit in what is left. Costs are estimates from list prices, also for jobs on a subscription. Leave it empty for no limit."
            error={fields.refused("monthlyUsd")}
          >
            <FieldControl
              class={inputClass}
              name="monthlyUsd"
              type="number"
              min="0"
              step="any"
              defaultValue={props.limit.monthlyUsd ?? ""}
              readonly={fields.pending()}
            />
          </Field>
        )}
      </FormDialog>
    </>
  );
}
