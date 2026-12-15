import type { ToolCalls } from "contract";
import { For, Show } from "solid-js";

import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";

import { formatCount } from "../format.ts";

/**
 * A job's or a Batch's tool calls by tool name, in a disclosure closed until opened, with nothing
 * shown before any call.
 */
export function ToolCallsLedger(props: { calls: ToolCalls | undefined }) {
  // By name, so rows keep their places as counts grow between reads.
  const names = () => Object.keys(props.calls ?? {}).toSorted();
  // Neither Show is keyed and each count is read from the map, so a read with new counts keeps the
  // same `details`, and it stays open.
  return (
    <Show when={names().length > 0}>
      <details>
        <summary class="cursor-pointer py-2 font-medium touch:py-3">Show tool calls</summary>
        <Table>
          <caption class="sr-only">Tool calls by tool</caption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Tool</TableHead>
              <TableHead scope="col" class="text-end">
                Calls
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <For each={names()}>
              {(name) => (
                <TableRow>
                  <TableHead scope="row" class="whitespace-normal wrap-anywhere">
                    <code>{name}</code>
                  </TableHead>
                  <TableCell class="text-end">{formatCount(props.calls?.[name] ?? 0)}</TableCell>
                </TableRow>
              )}
            </For>
          </TableBody>
        </Table>
        <p class="note">These are calls: one web search call can run several searches.</p>
      </details>
    </Show>
  );
}
