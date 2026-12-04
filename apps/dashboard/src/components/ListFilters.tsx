import type { JSX } from "@solidjs/web";
import type { QueryKey } from "@tanstack/solid-query";
import { Link } from "@tanstack/solid-router";
import {
  For,
  Show,
  createContext,
  createEffect,
  createSignal,
  onFlush,
  useContext,
} from "solid-js";
import * as z from "zod/mini";

import { buttonVariants, Button } from "~/components/ui/button";

import { focusIfLost, focusAfterLinkDrops } from "../form.ts";
import { formatCount } from "../format.ts";
import { listPages } from "../list-pages.ts";
import { createSearchForm } from "../search-form.ts";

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
    <fieldset class="check-group is-inline">
      <legend>Status</legend>
      <For each={props.statuses}>
        {(status) => (
          <label class="check">
            <input
              type="checkbox"
              name="status"
              value={status}
              defaultChecked={props.selected?.includes(status) ?? false}
            />
            <span class={["mark", `mark-${status}`]} aria-hidden="true" />
            {props.words[status]}
          </label>
        )}
      </For>
    </fieldset>
  );
}

/** Apply and Clear return focus to the visible filter control, including after error recovery. */
function filterFocusTarget(to: keyof typeof listPages) {
  const id = listPages[to].filters;
  const toggle = document.querySelector<HTMLButtonElement>(`button[aria-controls="${id}"]`);
  return toggle?.checkVisibility()
    ? toggle
    : document.querySelector<HTMLButtonElement>(`#${id} button[type=submit]`);
}

function createFilterPanel() {
  const [open, setOpen] = createSignal(false);
  return {
    open,
    toggle: () => setOpen((wasOpen) => !wasOpen),
    // Close before navigation starts waiting for the next list.
    close: () => onFlush(() => setOpen(false)),
  };
}

const FilterPanel = createContext<ReturnType<typeof createFilterPanel>>();

/** The filter form and its results share one disclosure, including when the list read fails. */
export function ListFilterPanel(props: { children: JSX.Element }) {
  const panel = createFilterPanel();
  return <FilterPanel value={panel}>{props.children}</FilterPanel>;
}

export function ClearFiltersLink(props: { to: keyof typeof listPages; children: string }) {
  const { close } = useContext(FilterPanel);
  const target = () => filterFocusTarget(props.to);
  const returnToFilters = focusAfterLinkDrops(target, () => {
    close();
    const control = target();
    if (control?.checkVisibility()) control.focus();
  });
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
  applied: number;
  label: string;
  onReset: () => void;
  firstRow: JSX.Element;
  children: JSX.Element;
}) {
  const id = () => listPages[props.to].filters;
  const { open, toggle, close } = useContext(FilterPanel);

  const { pending, onSubmit, resetForNavigation } = createSearchForm({
    to: props.to,
    schema: props.schema,
    queryKey: props.queryKey,
    beforeSubmit() {
      close();
      filterFocusTarget(props.to)?.focus();
    },
  });

  // Defaults follow the applied filters across navigation.
  let form: HTMLFormElement | undefined;
  createEffect(
    () => props.filters,
    () => {
      if (form) resetForNavigation(form);
      // Back can remove the focused Clear link along with the last filter.
      if (!props.applied) focusIfLost(filterFocusTarget(props.to));
    },
    { defer: true },
  );

  return (
    <div class="filters">
      {/* Hidden where the filters show inline, at the 760px of their rules in components.css, which
          cannot hide it themselves: Solid UI's classes sit in a later layer. */}
      <button
        type="button"
        class={buttonVariants({
          variant: "outline",
          class: "filter-toggle [@media(width>760px)]:hidden",
        })}
        aria-expanded={open() ? "true" : "false"}
        aria-controls={id()}
        onClick={toggle}
      >
        Filters
        <Show when={props.applied > 0}> ({formatCount(props.applied)} applied)</Show>
      </button>
      <form
        ref={(element) => {
          form = element;
        }}
        id={id()}
        class="filters-form"
        aria-label={props.label}
        onReset={props.onReset}
        onSubmit={onSubmit}
      >
        <div class="filters-row">{props.firstRow}</div>
        <div class="filters-row">
          {props.children}
          <span class="filter-act">
            <Button variant="outline" type="submit" disabled={pending()} focusableWhenDisabled>
              Apply
            </Button>
            <Show when={props.applied > 0}>
              <ClearFiltersLink to={props.to}>Clear</ClearFiltersLink>
            </Show>
          </span>
        </div>
      </form>
    </div>
  );
}
