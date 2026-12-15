import { useQuery } from "@tanstack/solid-query";
import { Link, createFileRoute } from "@tanstack/solid-router";
import type { ListedBatch } from "contract";
import { For, Repeat, Show } from "solid-js";

import { Skeleton } from "~/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";

import { hubFailureDetail, readFromHub } from "../../../api-client.ts";
import { totalJobs, unfinishedJobs } from "../../../batch.ts";
import { BatchStatus, BatchConditions } from "../../../components/BatchStatus.tsx";
import { FailedReadNotice, ReadErrorPage } from "../../../components/FailedReadNotice.tsx";
import { Instant } from "../../../components/Instant.tsx";
import { JobSubmitter } from "../../../components/JobReferences.tsx";
import { EmptyList, ListEnd, PagingLink } from "../../../components/ListEnd.tsx";
import { ClearFiltersLink } from "../../../components/ListFilters.tsx";
import { formatCount, timeZoneNote } from "../../../format.ts";
import { listPages } from "../../../list-pages.ts";
import { PAGE_LOAD, REFRESH_INTERVAL_MS, availableRunners, orpc } from "../../../query.ts";
import { filterCount, listInput, batchesSearchSchema } from "./batches.tsx";

export const Route = createFileRoute("/_signed-in/_member/batches/")({
  loaderDeps: ({ search }) => batchesSearchSchema.parse(search),
  loader: async ({ context, deps }) => {
    if (!context.member) return;
    await readFromHub("The Batches", () =>
      context.queryClient.query(
        orpc.batches.list.queryOptions({ input: listInput(deps), ...PAGE_LOAD }),
      ),
    );
  },
  pendingComponent: () => (
    <>
      <BatchTable />
      <p role="status" class="sr-only">
        Loading Batches
      </p>
    </>
  ),
  errorComponent: (props) => {
    const search = Route.useLoaderDeps();
    return (
      <ReadErrorPage {...props} heading="Batches">
        <Show when={filterCount(search())}>
          <p>
            <ClearFiltersLink to="/batches">Clear the filters</ClearFiltersLink>
          </p>
        </Show>
        <Show when={search().after}>
          <p>
            <PagingLink to="/batches" />
          </p>
        </Show>
      </ReadErrorPage>
    );
  },
  component: BatchList,
});

function BatchList() {
  const search = Route.useLoaderDeps();
  const list = useQuery(() =>
    orpc.batches.list.queryOptions({
      input: listInput(search()),
      refetchInterval: REFRESH_INTERVAL_MS,
    }),
  );
  const runners = useQuery(() => orpc.runners.list.queryOptions());
  const filtered = () => filterCount(search()) > 0;
  return (
    <>
      <Show when={list.isError || list.data.batches.length}>
        <p class="note">{timeZoneNote()}</p>
      </Show>
      <Show when={list.isError}>
        <FailedReadNotice
          what="The Batches"
          detail={hubFailureDetail(list.error)}
          failedAt={list.errorUpdatedAt}
          readAt={list.dataUpdatedAt}
        />
      </Show>
      <Show
        when={list.data.batches.length}
        fallback={
          <EmptyList
            to="/batches"
            filtered={filtered()}
            after={search().after}
            runners={runners.isError ? undefined : availableRunners(runners)}
          />
        }
      >
        <a
          class="sr-only focus:not-sr-only focus:inline-flex focus:min-h-11 focus:items-center"
          href={`#${listPages["/batches"].end}`}
        >
          Skip to the end of the list
        </a>
        <BatchTable batches={list.data.batches} />
        <ListEnd
          to="/batches"
          after={search().after}
          filtered={filtered()}
          length={list.data.batches.length}
          older={list.data.hasMore ? list.data.batches.at(-1)?.id : undefined}
        />
      </Show>
    </>
  );
}

const creatorColumn = "hidden @3xl:table-cell";
const createdColumn = "hidden @xl:table-cell";
const COLUMNS = [
  { heading: "Batch" },
  { heading: "Status" },
  { heading: "Unfinished", cell: "text-end" },
  { heading: "Failed", cell: "text-end" },
  { heading: "Jobs", cell: "text-end" },
  { heading: "Created by", cell: creatorColumn },
  { heading: "Created", cell: createdColumn },
];
function BatchTable(props: { batches?: ListedBatch[] }) {
  return (
    <div class="@container" aria-busy={props.batches ? undefined : "true"}>
      <Table aria-hidden={props.batches ? undefined : "true"}>
        <caption class="sr-only">Batches</caption>
        <TableHeader>
          <TableRow>
            {COLUMNS.map(({ cell, heading }) => (
              <TableHead scope="col" class={cell}>
                {heading}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          <Show
            when={props.batches}
            fallback={
              <Repeat count={8}>
                {() => (
                  <TableRow>
                    {COLUMNS.map(({ cell }) => (
                      <TableCell class={cell}>
                        <Skeleton class="h-3 max-w-32" />
                      </TableCell>
                    ))}
                  </TableRow>
                )}
              </Repeat>
            }
          >
            <For each={props.batches} keyed={(batch) => batch.id}>
              {(batch) => (
                <TableRow>
                  <TableCell>
                    <Link
                      to="/batches/$id"
                      params={{ id: batch().id }}
                      title={batch().id}
                      class="stands-alone inline-block max-w-48 content-center truncate font-mono @xl:max-w-96"
                    >
                      {batch().id}
                    </Link>
                  </TableCell>
                  <TableCell class="max-w-48">
                    <BatchStatus batch={batch()} />
                    <BatchConditions batch={batch()} />
                  </TableCell>
                  <TableCell class="text-end">
                    {formatCount(unfinishedJobs(batch().jobCounts))}
                  </TableCell>
                  <TableCell class="text-end">{formatCount(batch().jobCounts.failed)}</TableCell>
                  <TableCell class="text-end">
                    {formatCount(totalJobs(batch().jobCounts))}
                  </TableCell>
                  <TableCell class={creatorColumn}>
                    <div class="max-w-48 whitespace-normal wrap-anywhere">
                      <JobSubmitter submitter={batch().submitter} inList />
                    </div>
                  </TableCell>
                  <TableCell class={createdColumn}>
                    <Instant value={batch().createdAt} />
                  </TableCell>
                </TableRow>
              )}
            </For>
          </Show>
        </TableBody>
      </Table>
    </div>
  );
}
