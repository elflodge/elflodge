import type { JSX } from "@solidjs/web";
import type { QueryKey } from "@tanstack/solid-query";
import { Link } from "@tanstack/solid-router";
import { createDialogController } from "@ui-sdk/solid/dialog";
import { For, Show, createEffect, createUniqueId, onFlush } from "solid-js";
import * as z from "zod/mini";

import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "~/components/ui/sheet";

import { buttonClass } from "../button.ts";
import { focusIfLost, focusAfterLinkDrops } from "../form.ts";
import { listPages } from "../list-pages.ts";
import { createSearchForm } from "../search-form.ts";
import { FieldGroup } from "./Field.tsx";

// One checked status is a scalar. Equal sets in any URL order share one list read.
export function statusFilter<T extends string>(status: z.ZodMiniType<T> & { options: T[] }) {
  return z.catch(
    z.optional(
      z.union([
        z.pipe(
          z.array(status).check(z.minLength(1)),
          z.transform((selected) => status.options.filter((value) => selected.includes(value))),
        ),
        z.pipe(
          status,
          z.transform((one) => [one]),
        ),
      ]),
    ),
    undefined,
  );
}

export function StatusFilters<T extends string>(props: {
  statuses: readonly T[];
  words: Record<T, string>;
  selected?: T[];
}) {
  return (
    <FieldGroup label="Status">
      <div class="flex flex-wrap gap-x-4">
        <For each={props.statuses}>
          {(status) => (
            <label class="check">
              <input
                type="checkbox"
                name="status"
                value={status}
                defaultChecked={props.selected?.includes(status) ?? false}
              />
              {props.words[status]}
            </label>
          )}
        </For>
      </div>
    </FieldGroup>
  );
}

/** Clears the filters in the address. Focus goes to Filters, also once a failed read shows it again. */
export function ClearFiltersLink(props: { to: keyof typeof listPages; children: string }) {
  const trigger = () => document.getElementById(listPages[props.to].filters);
  const returnToFilters = focusAfterLinkDrops(trigger, () => trigger()?.focus());
  return (
    <Link
      activeOptions={{ exact: true }}
      to={props.to}
      search={{}}
      class="stands-alone"
      onClick={returnToFilters}
    >
      {props.children}
    </Link>
  );
}

export function ListFilters<T extends Record<string, unknown>>(props: {
  to: keyof typeof listPages;
  schema: z.ZodMiniType<T>;
  filters: T;
  queryKey: (filters: T) => QueryKey;
  /** The filters in the address, each in words, such as "Batch: march". */
  applied: string[];
  title: string;
  onReset: () => void;
  children: JSX.Element;
}) {
  const sheet = createDialogController();
  const formId = createUniqueId();
  const triggerId = () => listPages[props.to].filters;

  const { pending, onSubmit, resetForNavigation } = createSearchForm({
    to: props.to,
    schema: props.schema,
    queryKey: props.queryKey,
    // On its own: a write in the form's action would be held until the list is read.
    beforeSubmit: () => onFlush(() => sheet.close()),
  });

  // Defaults follow the applied filters across navigation.
  let form: HTMLFormElement | undefined;
  createEffect(
    () => props.filters,
    () => {
      if (form) resetForNavigation(form);
      // Back can remove the focused Clear link along with the last filter.
      if (!props.applied.length) focusIfLost(document.getElementById(triggerId()));
    },
    { defer: true },
  );

  return (
    <div class="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 wrap-anywhere">
      {/* In the body, as FormDialog is, so rows a poll adds behind the sheet are inert too. */}
      <Sheet controller={sheet} container={document.body}>
        <SheetTrigger id={triggerId()} class={buttonClass({ variant: "outline" })}>
          Filters
        </SheetTrigger>
        {/* Kept mounted so edits not yet applied survive closing the sheet. */}
        <SheetContent keepMounted>
          <SheetHeader>
            <SheetTitle>{props.title}</SheetTitle>
          </SheetHeader>
          <form
            ref={(element) => {
              form = element;
            }}
            id={formId}
            class="grid gap-3 overflow-y-auto px-4 py-1"
            onReset={props.onReset}
            onSubmit={onSubmit}
          >
            {props.children}
          </form>
          <SheetFooter>
            <Button type="submit" form={formId} disabled={pending()} focusableWhenDisabled>
              Apply
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <Show when={props.applied.length}>
        {/* Safari drops a list's role with its markers. */}
        <ul class="contents whitespace-pre-wrap" role="list" aria-label="Applied filters">
          <For each={props.applied}>{(criterion) => <li>{criterion}</li>}</For>
        </ul>
        <ClearFiltersLink to={props.to}>Clear</ClearFiltersLink>
      </Show>
    </div>
  );
}
