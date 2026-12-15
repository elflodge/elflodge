import type { JSX } from "@solidjs/web";
import type { Labels } from "contract";
import { For, Show, createMemo } from "solid-js";

import { PageHeader } from "~/components/PageHeader.tsx";
import { Skeleton } from "~/components/ui/skeleton";

type RecordKind = "Job" | "Batch";

export function RecordHeading(props: { kind: RecordKind; children: JSX.Element }) {
  return (
    <PageHeader
      title={
        <span class="block font-mono font-medium wrap-anywhere">
          <span class="mb-1 block font-sans text-sm text-muted-foreground">{props.kind}</span>
          {props.children}
        </span>
      }
    />
  );
}

export function LoadingRecord(props: { kind: RecordKind }) {
  return (
    <>
      <RecordHeading kind={props.kind}>
        <Skeleton class="my-1 h-5 w-48" />
      </RecordHeading>
      <div class="space-y-2" aria-busy="true">
        <Skeleton class="h-3" />
        <Skeleton class="h-3 w-[70%]" />
        <Skeleton class="h-3 w-24" />
      </div>
      <p class="sr-only" role="status">
        Loading the {props.kind === "Job" ? "job" : "Batch"}
      </p>
    </>
  );
}

export function RecordLabels(props: { labels: Labels | undefined }) {
  const entries = createMemo(() => Object.entries(props.labels ?? {}));
  return (
    <Show when={entries().length}>
      <dt>Labels</dt>
      <dd>
        <ul class="grid gap-1 font-mono text-xs">
          <For each={entries()}>
            {(entry) => (
              <li>
                <span class="text-muted-foreground">{entry[0]}=</span>
                {entry[1]}
              </li>
            )}
          </For>
        </ul>
      </dd>
    </Show>
  );
}
