import { Link } from "@tanstack/solid-router";
import type { Runner } from "contract";
import { Match, Show, Switch } from "solid-js";

import { Empty } from "~/components/ui/empty";

import { focusAfterLinkDrops } from "../form.ts";
import { formatCount } from "../format.ts";
import { listPages } from "../list-pages.ts";
import { ClearFiltersLink } from "./ListFilters.tsx";

type ListAddressState = {
  to: keyof typeof listPages;
  filtered: boolean;
  after?: string;
};

// Link tracks its options before the router evaluates a search updater outside Solid tracking.
// Capture the cursor here so Older also updates its href between two populated pages.
function pageSearch(after?: string) {
  return (previous: Record<string, unknown>) => ({ ...previous, after });
}

/** If paging removes the link the reader used, keep their place at the new list end. */
export function PagingLink(props: { to: keyof typeof listPages; after?: string }) {
  const follow = focusAfterLinkDrops(() => document.getElementById(listPages[props.to].end));
  return (
    <Link
      activeOptions={{ exact: true }}
      from={props.to}
      to="."
      search={pageSearch(props.after)}
      class="stands-alone"
      onClick={follow}
    >
      {props.after ? "Older" : "Newest"} {listPages[props.to].plural}
    </Link>
  );
}

/** The way to newer and older pages, where there are any. */
export function ListEnd(props: ListAddressState & { length: number; older?: string }) {
  const list = () => listPages[props.to];
  return (
    <p
      class="flex flex-wrap items-center gap-x-4 gap-y-2 pt-4 text-xs text-muted-foreground"
      id={list().end}
      tabindex="-1"
    >
      <span>
        {formatCount(props.length)} read;{" "}
        {props.older
          ? "the hub gives no total."
          : props.filtered
            ? "no more match."
            : `there are no older ${list().plural}.`}
      </span>
      <Show when={props.after}>
        <PagingLink to={props.to} />
      </Show>
      {/* Read directly: the cursor moves as the list is read again, and the link keeps the focus. */}
      <Show when={props.older}>
        <PagingLink to={props.to} after={props.older} />
      </Show>
    </p>
  );
}

/**
 * An empty list can mean the cursor is past the last page, no records match the filters, or
 * nothing has been submitted. Only the last case needs the Runner roster to suggest a next step.
 */
export function EmptyList(props: ListAddressState & { runners?: Runner[] }) {
  const list = () => listPages[props.to];
  return (
    <Empty>
      <Switch>
        <Match when={props.after}>
          <h2 id={list().end} tabindex="-1">
            No older {list().plural}
          </h2>
          <p>
            <PagingLink to={props.to} />
          </p>
        </Match>
        <Match when={props.filtered}>
          <h2 id={list().end} tabindex="-1">
            No {list().singular} matches these filters
          </h2>
          <p>
            <ClearFiltersLink to={props.to}>Clear the filters</ClearFiltersLink>
          </p>
        </Match>
        <Match when={true}>
          <h2 id={list().end} tabindex="-1">
            No {list().plural} yet
          </h2>
          <Switch>
            <Match when={props.runners?.every((runner) => !runner.connected)}>
              <p>Jobs run on Runners, and no Runner is connected to this hub.</p>
              <p>
                <Link to="/runners" class="stands-alone">
                  Add Runner
                </Link>
              </p>
            </Match>
            <Match when={props.runners !== undefined}>
              <p>
                {list().empty}
                <Show when={props.to === "/batches"}>
                  <code>elflodge batches submit</code>
                </Show>
              </p>
            </Match>
          </Switch>
        </Match>
      </Switch>
    </Empty>
  );
}
