import { useQuery } from "@tanstack/solid-query";
import { Link, createFileRoute } from "@tanstack/solid-router";
import type { ListedJob, Runner } from "contract";
import { For, Repeat, Show, createMemo } from "solid-js";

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
import { FailedReadNotice, ReadErrorPage } from "../../../components/FailedReadNotice.tsx";
import { Instant } from "../../../components/Instant.tsx";
import { JobSubmitter, RunnerReference } from "../../../components/JobReferences.tsx";
import { BesideStatus, JobStatus } from "../../../components/JobStatus.tsx";
import { EmptyList, ListEnd } from "../../../components/ListEnd.tsx";
import { ClearFiltersLink } from "../../../components/ListFilters.tsx";
import {
  DAY,
  DAY_YEAR,
  LOCAL_ISO_DATE,
  DAY_TIME,
  TIME,
  USD_BUDGET,
  elapsedSince,
  formatCount,
  formatUsd,
  timeZoneNote,
} from "../../../format.ts";
import { listPages } from "../../../list-pages.ts";
import { PAGE_LOAD, REFRESH_INTERVAL_MS, availableRunners, orpc } from "../../../query.ts";
import { shortIds } from "../../../short-ids.ts";
import { filterCount, jobsSearchSchema } from "./jobs.tsx";

export const Route = createFileRoute("/_signed-in/_member/jobs/")({
  // Both reads take only the declared filters and cursor, including after a sign-in redirect.
  loaderDeps: ({ search }) => jobsSearchSchema.parse(search),
  loader: async ({ context, deps }) => {
    if (!context.member) return;
    await readFromHub("The jobs", () =>
      context.queryClient.query(orpc.jobs.list.queryOptions({ input: deps, ...PAGE_LOAD })),
    );
  },
  pendingComponent: LoadingList,
  errorComponent: (props) => {
    const search = Route.useLoaderDeps();
    return (
      <ReadErrorPage {...props} heading="Jobs">
        <Show when={filterCount(search()) > 0}>
          <p>
            <ClearFiltersLink to="/jobs">Clear the filters</ClearFiltersLink>
          </p>
        </Show>
      </ReadErrorPage>
    );
  },
  component: Jobs,
});

function Jobs() {
  const search = Route.useLoaderDeps();
  const jobs = useQuery(() =>
    orpc.jobs.list.queryOptions({ input: search(), refetchInterval: REFRESH_INTERVAL_MS }),
  );
  const runners = useQuery(() => orpc.runners.list.queryOptions());
  return (
    <>
      <Show when={jobs.isError || jobs.data.jobs.length}>
        <p class="note">{timeZoneNote()}</p>
      </Show>
      <Show when={jobs.isError}>
        <FailedReadNotice
          what="The jobs"
          detail={hubFailureDetail(jobs.error)}
          failedAt={jobs.errorUpdatedAt}
          readAt={jobs.dataUpdatedAt}
        />
      </Show>
      <Show
        when={jobs.data.jobs.length}
        fallback={
          <EmptyList
            to="/jobs"
            after={search().after}
            filtered={filterCount(search()) > 0}
            runners={runners.isError ? undefined : availableRunners(runners)}
          />
        }
      >
        <a
          class="sr-only focus:not-sr-only focus:inline-flex focus:min-h-11 focus:items-center"
          href={`#${listPages["/jobs"].end}`}
        >
          Skip to the end of the list
        </a>
        <JobsTable
          jobs={jobs.data.jobs}
          runners={availableRunners(runners) ?? []}
          readAt={jobs.dataUpdatedAt}
        />
        <ListEnd
          to="/jobs"
          after={search().after}
          filtered={filterCount(search()) > 0}
          length={jobs.data.jobs.length}
          older={jobs.data.hasMore ? jobs.data.jobs.at(-1)?.id : undefined}
        />
      </Show>
    </>
  );
}

// Keep both links, status, time and spend in the scrollable table at every width.
// The job page has the other details when the list has no room for them.
const submitterColumn = "hidden @7xl:table-cell";
const labelsColumn = "hidden @6xl:table-cell";
const runnerColumn = "hidden @5xl:table-cell";
const tokensColumn = "hidden text-end @6xl:table-cell";
const COLUMNS = [
  { heading: "Status" },
  { heading: "Job" },
  { heading: "Batch" },
  { heading: "Time" },
  { cell: "text-end", heading: "Cost of budget", unit: "so far, USD, est." },
  { cell: runnerColumn, heading: "Runner" },
  { cell: tokensColumn, heading: "Tokens", unit: "so far" },
  { cell: labelsColumn, heading: "Labels" },
  { cell: submitterColumn, heading: "Submitter" },
];

function ListHead() {
  return (
    <TableHeader>
      <TableRow>
        {COLUMNS.map(({ cell, heading, unit }) => (
          <TableHead class={cell} scope="col">
            {heading}
            <Show when={unit}>
              <span class="unit">{unit}</span>
            </Show>
          </TableHead>
        ))}
      </TableRow>
    </TableHeader>
  );
}

function LoadingList() {
  return (
    <>
      <div class="@container" aria-busy="true">
        <Table aria-hidden="true">
          <ListHead />
          <TableBody>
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
          </TableBody>
        </Table>
      </div>
      <p class="sr-only" role="status">
        Loading jobs
      </p>
    </>
  );
}

/** The page's creation days, in newest-first order, each followed by the jobs created that day. */
function JobsTable(props: { jobs: ListedJob[]; runners: Runner[]; readAt: number }) {
  const ids = createMemo(() =>
    shortIds([
      ...props.runners.map((runner) => runner.id),
      ...props.jobs.flatMap((job) => (job.runner ? [job.runner.id] : [])),
    ]),
  );
  const days = createMemo(() =>
    Array.from(Map.groupBy(props.jobs, (job) => LOCAL_ISO_DATE.format(job.createdAt))),
  );
  const readDay = () => new Date(props.readAt);
  return (
    <div class="@container">
      <Table>
        <caption class="sr-only">Jobs</caption>
        <ListHead />
        <For each={days()} keyed={([day]) => day}>
          {(group) => {
            const createdAt = () => group()[1][0].createdAt;
            return (
              <TableBody>
                <TableRow class="bg-muted/50">
                  <TableHead
                    class="text-xs"
                    colspan={COLUMNS.length}
                    scope="rowgroup"
                    role="rowheader"
                  >
                    Created {group()[0] === LOCAL_ISO_DATE.format(props.readAt) && "today, "}
                    <time datetime={group()[0]}>
                      {(createdAt().getFullYear() === readDay().getFullYear()
                        ? DAY
                        : DAY_YEAR
                      ).format(createdAt())}
                    </time>
                  </TableHead>
                </TableRow>
                <For each={group()[1]} keyed={(job) => job.id}>
                  {(job) => <JobRow job={job()} runnerIds={ids()} readAt={props.readAt} />}
                </For>
              </TableBody>
            );
          }}
        </For>
      </Table>
    </div>
  );
}

function JobRow(props: { job: ListedJob; runnerIds: Map<string, string>; readAt: number }) {
  // The tail distinguishes jobs created together, which share their UUIDv7 timestamp prefix.
  const shortId = () => `…${props.job.id.slice(-8)}`;
  return (
    <TableRow>
      <TableCell class="max-w-48">
        <JobStatus status={props.job.status} lastRecorded={!!props.job.statusUnknown} />
        <BesideStatus job={props.job} />
      </TableCell>
      <TableCell>
        <span class="flex items-baseline gap-2">
          <Link
            class="stands-alone inline-block max-w-48 content-center truncate font-mono @xl:max-w-80"
            title={props.job.customId}
            to="/jobs/$id"
            params={{ id: props.job.id }}
          >
            {props.job.customId}
          </Link>
          <span class="sid" title={props.job.id}>
            {shortId()}
          </span>
        </span>
      </TableCell>
      <TableCell>
        <Link
          to="/batches/$id"
          params={{ id: props.job.batchId }}
          class="stands-alone inline-block max-w-48 content-center truncate font-mono"
          title={props.job.batchId}
        >
          {props.job.batchId}
        </Link>
      </TableCell>
      <TableCell>
        <JobTime job={props.job} readAt={props.readAt} />
      </TableCell>
      <TableCell class="text-end">
        <Show when={props.job.startedAt}>
          {formatUsd(props.job.usage.cost.totalUsd)}
          <span class="text-muted-foreground">
            {" "}
            of {USD_BUDGET.format(props.job.modelBudgetUsd)}
          </span>
        </Show>
      </TableCell>
      <TableCell class={runnerColumn}>
        <Show when={props.job.runner} keyed>
          {(runner) => (
            <div class="max-w-48">
              <RunnerReference
                runner={runner}
                shortId={props.runnerIds.get(runner.id) ?? runner.id}
              />
            </div>
          )}
        </Show>
      </TableCell>
      <TableCell class={tokensColumn}>
        <Show when={props.job.startedAt}>{formatCount(props.job.usage.totalTokens)}</Show>
      </TableCell>
      <TableCell class={labelsColumn}>
        <Labels labels={props.job.labels} />
      </TableCell>
      <TableCell class={submitterColumn}>
        <span class="block max-w-48 whitespace-normal wrap-anywhere">
          <JobSubmitter submitter={props.job.submitter} inList />
        </span>
      </TableCell>
    </TableRow>
  );
}

function Labels(props: { labels: ListedJob["labels"] }) {
  const entries = createMemo(() => Object.entries(props.labels));
  return (
    <ul class="labels is-line max-w-44">
      <Show when={entries()[0]} keyed>
        {([key, value]) => (
          <li>
            <span class="cut" title={`${key}=${value}`}>
              <span class="text-muted-foreground">{key}</span>
              <span class="mx-0.5 text-muted-foreground">=</span>
              {value}
            </span>
          </li>
        )}
      </Show>
      <Show when={entries().length > 1}>
        <li
          class="shrink-0 font-sans text-muted-foreground"
          title={entries()
            .map(([key, value]) => `${key}=${value}`)
            .join(", ")}
        >
          +{entries().length - 1}
          <span class="sr-only"> more Labels</span>
        </li>
      </Show>
    </ul>
  );
}

/** The latest of when the job was created, started and ended, and which it is. */
function JobTime(props: { job: ListedJob; readAt: number }) {
  const moment = (): [string, Date] => {
    const { createdAt, startedAt, endedAt } = props.job;
    if (endedAt) return ["ended", endedAt];
    if (startedAt) return ["started", startedAt];
    return ["created", createdAt];
  };
  const sameDay = () =>
    LOCAL_ISO_DATE.format(moment()[1]) === LOCAL_ISO_DATE.format(props.job.createdAt);
  return (
    <>
      {moment()[0]} <Instant value={moment()[1]} format={sameDay() ? TIME : DAY_TIME} />
      <Show when={sameDay() && !props.job.endedAt}>
        <span class="text-muted-foreground">, {elapsedSince(moment()[1], props.readAt)}</span>
      </Show>
    </>
  );
}
