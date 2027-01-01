import { skipToken, useQuery } from "@tanstack/solid-query";
import { Link, createFileRoute, notFound, useRouteContext } from "@tanstack/solid-router";
import { jobRefSchema, problemOf } from "contract";
import {
  Match,
  Show,
  Switch,
  createMemo,
  createSignal,
  deep,
  latest,
  mapArray,
  onSettled,
} from "solid-js";

import { cn } from "~/lib/utils";

import { HubReadError, hubFailureDetail } from "../../../api-client.ts";
import { FailedReadNotice, ReadErrorPage } from "../../../components/FailedReadNotice.tsx";
import { FallbackPage } from "../../../components/FallbackPage.tsx";
import { Instant } from "../../../components/Instant.tsx";
import { JobActivity } from "../../../components/JobActivity.tsx";
import { JobControls } from "../../../components/JobControls.tsx";
import { JobGiven } from "../../../components/JobGiven.tsx";
import {
  JobArtifacts,
  JobFacts,
  JobLimits,
  JobOutputOrFailure,
} from "../../../components/JobRecord.tsx";
import { jobName } from "../../../components/JobReferences.tsx";
import { RunSentence } from "../../../components/JobRun.tsx";
import { JobTimeline } from "../../../components/JobTimeline.tsx";
import { RecordCrumbs } from "../../../components/RecordCrumbs.tsx";
import { LoadingRecord, RecordHeading } from "../../../components/RecordDetails.tsx";
import { focusIfLost } from "../../../form.ts";
import { TIME_ZONED } from "../../../format.ts";
import { readJobEvent } from "../../../job-event-record.ts";
import { useJobEvents } from "../../../job-events.ts";
import { groupJobEvents } from "../../../job-runs.ts";
import { memberPageHead } from "../../../page-title.ts";
import { PAGE_LOAD, REFRESH_INTERVAL_MS, orpc } from "../../../query.ts";
import { browserOnline, readIsFresh } from "../../../read-freshness.ts";

// UUIDs in addresses accept either case. The hub returns them in lowercase, including on a control.
function jobQuery(id: string) {
  return orpc.jobs.get.queryOptions({ input: { id: id.toLowerCase() } });
}

export const Route = createFileRoute("/_signed-in/_member/jobs_/$id")({
  head: ({ match, params }) => {
    // The loader has warmed the cache the page reads; when it holds none, as after a failed read or
    // for an account that is no member, the address names the job.
    const job = match.context.queryClient.getQueryData(jobQuery(params.id).queryKey);
    const name =
      match.status === "notFound" ? "Job not found" : `Job ${job ? jobName(job) : params.id}`;
    return memberPageHead(match.context, name);
  },
  loader: async ({ context, params }) => {
    if (!context.member) return;
    if (!jobRefSchema.safeParse(params).success) throw notFound({ data: params.id });
    try {
      await context.queryClient.query({ ...jobQuery(params.id), ...PAGE_LOAD });
    } catch (error) {
      if (problemOf(error)?.status === 404) throw notFound({ data: params.id });
      throw new HubReadError("The job", error);
    }
  },
  remountDeps: ({ params }) => params.id,
  pendingComponent: () => <LoadingRecord kind="Job" />,
  notFoundComponent: (props) => (
    <MissingJob id={typeof props.data === "string" ? props.data : ""} />
  ),
  errorComponent: (props) => <ReadErrorPage {...props} heading="Job" />,
  component: JobPage,
});

/**
 * `replaced` when it takes the place of the job's page, whose focus went with the page: when the
 * job read answers 404, and with the page any confirmation open on it.
 */
function MissingJob(props: { id: string; deleted?: boolean; replaced?: boolean }) {
  let jobsLink: HTMLAnchorElement | undefined;
  onSettled(() => {
    if (props.replaced) focusIfLost(jobsLink);
  });
  return (
    <FallbackPage heading={props.deleted ? "This job was deleted" : "Job not found"}>
      <Show when={!props.deleted}>
        <p class="intro">
          No job with the ID <code class="wrap-anywhere">{props.id}</code>.
        </p>
      </Show>
      <p class="intro">
        <Link
          to="/jobs"
          class="stands-alone"
          ref={(element) => {
            jobsLink = element;
          }}
        >
          Jobs
        </Link>
      </p>
    </FallbackPage>
  );
}

function JobPage() {
  const params = Route.useParams();
  const session = useRouteContext({ from: "/_signed-in" });
  const [deletedHere, setDeletedHere] = createSignal(false);
  const member = () => session().membership.status === "member";
  const jobEvents = useJobEvents(
    () => params().id.toLowerCase(),
    () => member() && !deletedHere(),
  );
  const read = useQuery(() => ({
    ...jobQuery(params().id),
    enabled: member() && jobEvents.needsJobRead(),
    refetchInterval: (query) =>
      problemOf(query.state.error)?.status === 404 ? false : REFRESH_INTERVAL_MS,
  }));
  const online = browserOnline();
  const fresh = readIsFresh(() => read.dataUpdatedAt);
  const waitingForRead = () => !fresh() || read.isPaused;
  const current = () => online() && !waitingForRead() && !read.isRefetchError;
  // A stalled poll must leave the last answer readable while its live indication expires, so
  // `deep` reads every field inside `latest`. A changed field, a Date included, gives its object a
  // new identity. Keeping it with a projection froze this page on a resume, so a child holding
  // focus, a title or a live region reads such a value directly.
  const job = createMemo(() => latest(() => deep(read.data)));
  const lastRecorded = () => !current() || !!job().statusUnknown;
  const running = () => job().status === "running" && !lastRecorded() && !job().deletedAt;
  const events = mapArray(jobEvents.events, readJobEvent, { keyed: true });
  const groups = createMemo(() => groupJobEvents(events(), jobEvents.firstHeadEventId()));
  const stopped = () => {
    const record = job();
    return (
      !record.deletedAt &&
      !record.pendingControl &&
      (record.status === "paused" || record.status === "failed" || record.status === "cancelled")
    );
  };
  const endedBeforeStart = () => job().status !== "paused" && !job().startedAt;
  const batch = useQuery(() => {
    const id = job().batchId;
    return orpc.batches.get.queryOptions({
      input: id && stopped() && !endedBeforeStart() ? { id } : skipToken,
      refetchInterval: REFRESH_INTERVAL_MS,
    });
  });
  // Read as the job is, and only once read: before its first answer, `data` would suspend the page.
  const lastBatch = createMemo(() =>
    batch.dataUpdatedAt ? latest(() => deep(batch.data)) : undefined,
  );
  const cannotResume = () => {
    if (!stopped()) return undefined;
    if (endedBeforeStart()) return "It ended before it started, so it cannot be resumed.";
    // Until the Batch read succeeds, offer Resume and let the hub explain any Batch refusal.
    if (lastBatch()?.status === "cancelled")
      return "Its Batch was cancelled, so it cannot be resumed.";
    if (lastBatch()?.pendingControl?.type === "cancel")
      return "Its Batch is being cancelled, so it cannot be resumed.";
    if (job().status !== "paused" && !job().runner)
      return "Its Runner was removed, so it cannot be resumed.";
    // The Batch is read apart from the job, so a cancel of it may not show above yet.
    if (job().status !== "paused" && !job().resumableUntil)
      return "It can no longer be resumed. A job can be resumed for 7 days after it ends, unless its Batch is cancelled.";
    return undefined;
  };
  const resumeOffered = () => stopped() && !cannotResume();
  const output = createMemo(() => {
    const record = job();
    return record.status === "succeeded" && record.output !== undefined
      ? JSON.stringify(record.output, null, 2)
      : undefined;
  });
  const artifacts = () => {
    const record = job();
    return record.status === "succeeded" ? (record.artifacts ?? []) : [];
  };
  const failure = () => {
    const record = job();
    return record.status === "failed" ? record.failure : undefined;
  };
  const contentGone = () => !!job().deletedAt || !!job().contentExpiredAt;
  const kept = () => member() && !deletedHere() && !contentGone();
  // With an Output, the page is for checking it: the Output leads, beside what it was made from.
  const compares = () => output() !== undefined && !job().deletedAt;
  const limits = () => (
    <Show when={!job().deletedAt || job().startedAt}>
      <JobLimits
        job={job()}
        resumeOffered={resumeOffered()}
        countFrom={running() && jobEvents.isAtLatest() ? groups().countFrom : undefined}
      />
    </Show>
  );
  return (
    <Show
      when={!(read.isError && problemOf(read.error)?.status === 404)}
      fallback={
        <MissingJob id={params().id} deleted={deletedHere() || !!job().deletedAt} replaced />
      }
    >
      <RecordCrumbs to="/jobs" batchId={job().batchId} />
      <RecordHeading kind="Job">
        <span class="whitespace-break-spaces">{jobName(job())}</span>
      </RecordHeading>
      <Show
        when={
          !job().deletedAt &&
          (running() || job().status === "paused") &&
          jobEvents.isAtLatest() &&
          groups().sentenceRun
        }
      >
        <RunSentence run={groups().sentenceRun} status={job().status} />
      </Show>
      <Switch>
        <Match when={!online()}>
          <p class="note text-unknown">
            This browser is offline. The job was last read at{" "}
            <Instant value={new Date(read.dataUpdatedAt)} format={TIME_ZONED} />.
          </p>
        </Match>
        <Match when={read.isRefetchError}>
          <FailedReadNotice
            what="The job"
            detail={hubFailureDetail(read.error)}
            failedAt={read.errorUpdatedAt}
            readAt={read.dataUpdatedAt}
          />
        </Match>
        <Match when={waitingForRead()}>
          <p class="note text-unknown">
            The job has not been read since{" "}
            <Instant value={new Date(read.dataUpdatedAt)} format={TIME_ZONED} />.
          </p>
        </Match>
      </Switch>
      <div class="record-with-aside">
        <div
          class={cn(
            // The limits leave when the Output arrives, and could take the browser's scroll anchor
            // along.
            "record-sections [overflow-anchor:none]",
            compares() && "lg:col-span-full",
          )}
        >
          <div class="notice-flow">
            <JobControls
              job={job()}
              lastRecorded={lastRecorded()}
              cannotResume={cannotResume()}
              resumeOffered={resumeOffered()}
              deletedHere={deletedHere()}
              onDeleted={() => setDeletedHere(true)}
            />
          </div>
          <Show when={running()}>
            <JobActivity job={job()} />
          </Show>
          <Show when={!compares()}>{limits()}</Show>
          <Show when={failure()?.message} keyed>
            {(message) => <JobOutputOrFailure text={message} failure />}
          </Show>
        </div>
        <Show when={kept()}>
          <JobGiven job={job()} besideOutput={compares()}>
            <Show when={compares()}>
              <div class="record-sections content-start lg:col-start-1 lg:row-start-1">
                <Show when={output()} keyed>
                  {(text) => <JobOutputOrFailure text={text} />}
                </Show>
                <Show when={artifacts().length > 0}>
                  <JobArtifacts jobId={job().id} artifacts={artifacts()} />
                </Show>
              </div>
            </Show>
          </JobGiven>
        </Show>
        <Show when={compares()}>
          <div class="record-sections">{limits()}</div>
        </Show>
        <JobFacts
          job={job()}
          readAt={read.dataUpdatedAt}
          class={cn(
            // Beside the Events and what stands above them, but for an Output and what the job was
            // given, which take the whole width.
            !contentGone() &&
              (compares()
                ? "lg:col-start-2 lg:row-[3/span_2]"
                : "lg:col-start-2 lg:row-[1/span_3]"),
          )}
        />
        <Show when={!contentGone()}>
          <JobTimeline job={job()} running={running()} events={jobEvents} groups={groups()} />
        </Show>
      </div>
    </Show>
  );
}
