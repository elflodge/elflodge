import { CircleQuestionMark } from "@lucide/solid";
import { useQuery } from "@tanstack/solid-query";
import { Link, createFileRoute, notFound, useRouteContext } from "@tanstack/solid-router";
import { batchRefSchema, jobStatusSchema, problemOf, type Batch } from "contract";
import { For, Show, createMemo, deep, latest } from "solid-js";

import { Skeleton } from "~/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";

import { HubReadError, hubFailureDetail } from "../../../api-client.ts";
import { totalJobs } from "../../../batch.ts";
import { BatchControls } from "../../../components/BatchControls.tsx";
import { FailedReadNotice, ReadErrorPage } from "../../../components/FailedReadNotice.tsx";
import { FallbackPage } from "../../../components/FallbackPage.tsx";
import { Instant } from "../../../components/Instant.tsx";
import { JobSubmitter } from "../../../components/JobReferences.tsx";
import { JobStatus, STATUS_WORDS } from "../../../components/JobStatus.tsx";
import { RecordCrumbs } from "../../../components/RecordCrumbs.tsx";
import { ToolCallsLedger } from "../../../components/ToolCallsLedger.tsx";
import {
  DATE_TIME_SECONDS,
  formatCount,
  formatUsd,
  plural,
  timeZoneNote,
} from "../../../format.ts";
import { memberPageHead } from "../../../page-title.ts";
import { PAGE_LOAD, orpc, REFRESH_INTERVAL_MS } from "../../../query.ts";
import { browserOnline, readIsFresh } from "../../../read-freshness.ts";

export const Route = createFileRoute("/_signed-in/_member/batches_/$id")({
  head: ({ match, params }) =>
    memberPageHead(
      match.context,
      match.status === "notFound" ? "Batch not found" : `Batch ${params.id}`,
    ),
  loader: async ({ context, params }) => {
    if (!context.member) return;
    if (!batchRefSchema.safeParse(params).success) throw notFound({ data: params.id });
    try {
      await context.queryClient.query(
        orpc.batches.get.queryOptions({ input: params, ...PAGE_LOAD }),
      );
    } catch (error) {
      if (problemOf(error)?.status === 404) throw notFound({ data: params.id });
      throw new HubReadError("The Batch", error);
    }
  },
  remountDeps: ({ params }) => params.id,
  pendingComponent: () => (
    <>
      <RecordCrumbs to="/batches" />
      <div class="head">
        <h1 class="subject">
          <span class="kind">Batch</span>
          <Skeleton class="my-1 h-5 w-48" />
        </h1>
      </div>
      <div aria-busy="true">
        <Skeleton class="h-3" />
        <Skeleton class="h-3 w-[70%]" />
        <Skeleton class="h-3 w-24" />
      </div>
      <p class="sr-only" role="status">
        Loading the Batch
      </p>
    </>
  ),
  notFoundComponent: (props) => (
    <MissingBatch id={typeof props.data === "string" ? props.data : ""} />
  ),
  errorComponent: (props) => <ReadErrorPage {...props} heading="Batch" />,
  component: BatchPage,
});

function MissingBatch(props: { id: string }) {
  return (
    <FallbackPage heading="Batch not found">
      <p class="prose">
        No Batch with the ID <code class="wrap-anywhere">{props.id}</code>. IDs are compared
        exactly, capitals included.
      </p>
      <p class="prose">
        <Link to="/batches" class="stands-alone">
          Batches
        </Link>
      </p>
    </FallbackPage>
  );
}

function BatchPage() {
  const params = Route.useParams();
  const session = useRouteContext({ from: "/_signed-in" });
  const read = useQuery(() =>
    orpc.batches.get.queryOptions({
      input: { id: params().id },
      enabled: session().membership.status === "member",
      refetchInterval: REFRESH_INTERVAL_MS,
    }),
  );
  // To keep the ledger readable and let its live indication expire while a poll is held, `deep`
  // reads every field inside `latest`. A changed field gives its object a new identity, as on the
  // job page.
  const batch = createMemo(() => latest(() => deep(read.data)));
  const online = browserOnline();
  const fresh = readIsFresh(() => read.dataUpdatedAt);
  const current = () => online() && fresh() && !read.isPaused && !read.isRefetchError;
  return (
    <>
      <RecordCrumbs to="/batches" />
      <div class="head">
        <h1 class="subject">
          <span class="kind">Batch</span>
          {batch().id}
        </h1>
      </div>
      <p class="note">{timeZoneNote()}</p>
      <Show when={read.isError}>
        <FailedReadNotice
          what="The Batch"
          detail={hubFailureDetail(read.error)}
          failedAt={read.errorUpdatedAt}
          readAt={read.dataUpdatedAt}
        />
      </Show>
      <div class="record-with-aside">
        <div class="record-sections">
          <div>
            <BatchControls batch={batch()} />
          </div>
          <BatchJobs batch={batch()} current={current()} />
          <Show when={batch().usage.totalTokens > 0 || Object.keys(batch().toolCalls).length > 0}>
            <section aria-labelledby="batch-usage">
              <h2 id="batch-usage">Usage</h2>
              <dl>
                <dt>Cost{batch().status !== "cancelled" && " so far"}</dt>
                <dd>
                  {formatUsd(batch().usage.cost.totalUsd)} <span class="unit">USD, est.</span>
                </dd>
                <dt>Tokens{batch().status !== "cancelled" && " so far"}</dt>
                <dd>{formatCount(batch().usage.totalTokens)}</dd>
              </dl>
              <ToolCallsLedger calls={batch().toolCalls} />
              <p class="note">Counts its present jobs, running included.</p>
            </section>
          </Show>
        </div>
        <BatchFacts batch={batch()} />
      </div>
    </>
  );
}

function BatchJobs(props: { batch: Batch; current: boolean }) {
  const total = () => totalJobs(props.batch.jobCounts);
  // Unknown jobs keep their last recorded status. The Batch gives one unknown count across statuses.
  const runningLastRecorded = () => !props.current || props.batch.statusUnknownJobs > 0;
  return (
    <section aria-labelledby="batch-jobs">
      <h2 id="batch-jobs">Its jobs</h2>
      <Show when={total()} fallback={<p>It has no jobs.</p>}>
        <Table class="by-share text-xs sm:text-sm">
          <TableCaption class="sr-only m-0">Jobs by status</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Status</TableHead>
              <TableHead scope="col" class="text-end">
                Jobs
              </TableHead>
              <TableHead scope="col" class="w-1/3">
                Share
              </TableHead>
              <TableHead scope="col">
                <span class="sr-only">Jobs list</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          {/* Keep the row height steady when a count reaches zero and its link goes away. */}
          <TableBody class="[&_tr]:h-10 touch:[&_tr]:h-12 [&_td]:py-0">
            {jobStatusSchema.options.map((status) => (
              <TableRow>
                <TableHead scope="row">
                  <Show when={props.batch.jobCounts[status]} fallback={STATUS_WORDS[status]}>
                    <JobStatus
                      status={status}
                      lastRecorded={status === "running" && runningLastRecorded()}
                    />
                  </Show>
                </TableHead>
                <TableCell class="text-end">{formatCount(props.batch.jobCounts[status])}</TableCell>
                <TableCell>
                  <meter
                    min={0}
                    max={total()}
                    value={props.batch.jobCounts[status]}
                    aria-label={`Share of ${status} jobs`}
                    aria-valuetext={`${formatCount(props.batch.jobCounts[status])} of ${formatCount(total())} jobs`}
                  />
                </TableCell>
                <TableCell class="text-end">
                  <Show when={props.batch.jobCounts[status]}>
                    <Link
                      class="stands-alone"
                      to="/jobs"
                      search={{ batchId: props.batch.id, status: [status] }}
                    >
                      See them<span class="sr-only">: its {status} jobs</span>
                    </Link>
                  </Show>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
          <TableFooter>
            <TableRow>
              <TableHead scope="row">
                <Link class="stands-alone" to="/jobs" search={{ batchId: props.batch.id }}>
                  All its jobs
                </Link>
              </TableHead>
              <TableCell class="text-end">{formatCount(total())}</TableCell>
              <TableCell colspan={2} />
            </TableRow>
          </TableFooter>
        </Table>
        {/* Read directly: the count changes while its link may hold the focus. */}
        <Show when={props.batch.statusUnknownJobs}>
          <p class="note is-unknown">
            <CircleQuestionMark /> {formatCount(props.batch.statusUnknownJobs)} of these{" "}
            {plural(props.batch.statusUnknownJobs, "has", "have")} status unknown: each is counted
            under its last recorded status.{" "}
            <Link to="/jobs" search={{ batchId: props.batch.id, statusUnknown: true }}>
              See them<span class="sr-only">: its jobs with status unknown</span>
            </Link>
          </p>
        </Show>
      </Show>
    </section>
  );
}

function breakerSettings(breaker: Batch["breaker"]) {
  if (!breaker) return "Off";
  const canary = `Canary of ${formatCount(breaker.canary)} ${plural(breaker.canary, "job", "jobs")}`;
  if (breaker.canary && breaker.maxFailurePercent === 100) return canary + " only";
  return `${breaker.canary ? canary + ", then" : "No Canary;"} at most ${breaker.maxFailurePercent}% failed`;
}

function BatchFacts(props: { batch: Batch }) {
  return (
    <aside class="facts-aside" aria-labelledby="batch-facts">
      <h2 id="batch-facts">The Batch</h2>
      <dl>
        <dt>ID</dt>
        <dd class="font-mono select-all">{props.batch.id}</dd>
        <dt>Created</dt>
        <dd>
          <Instant value={props.batch.createdAt} format={DATE_TIME_SECONDS} />
        </dd>
        <dt>Created by</dt>
        <dd>
          <JobSubmitter submitter={props.batch.submitter} />
        </dd>
        <Show when={Object.keys(props.batch.labels).length}>
          <dt>Labels</dt>
          <dd>
            <ul class="labels">
              <For each={Object.entries(props.batch.labels)}>
                {(entry) => (
                  <li>
                    <span class="text-muted-foreground">{entry[0]}</span>
                    <span class="mx-0.5 text-muted-foreground">=</span>
                    {entry[1]}
                  </li>
                )}
              </For>
            </ul>
          </dd>
        </Show>
        <dt>Failure breaker</dt>
        <dd>{breakerSettings(props.batch.breaker)}</dd>
      </dl>
    </aside>
  );
}
