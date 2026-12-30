import { skipToken, useQuery, useQueryClient } from "@tanstack/solid-query";
import { Link, createFileRoute, notFound, useRouteContext } from "@tanstack/solid-router";
import { jobRefSchema, problemOf } from "contract";
import {
  Match,
  Show,
  Switch,
  createEffect,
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
import {
  GivenUnread,
  JobInput,
  JobInputFiles,
  JobInstructions,
} from "../../../components/JobGiven.tsx";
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
  // What the job was given never changes, so each part is read once and not again. It goes with
  // the job when that is deleted, here or elsewhere, and the page then keeps none of it.
  const kept = () => member() && !deletedHere() && !job().deletedAt;
  const inputsRead = useQuery(() =>
    orpc.jobs.inputs.queryOptions({
      input: kept() ? { id: job().id } : skipToken,
      staleTime: "static",
    }),
  );
  const agentRead = useQuery(() => {
    const id = job().batchId;
    return orpc.batches.agent.queryOptions({
      input: id && kept() ? { id } : skipToken,
      staleTime: "static",
    });
  });
  const queryClient = useQueryClient();
  createEffect(
    () => (job().deletedAt ? job().id : undefined),
    (id) => {
      if (!id) return;
      queryClient.removeQueries({ queryKey: orpc.jobs.inputs.key({ input: { id } }) });
      queryClient.removeQueries({ queryKey: orpc.jobs.downloadInputFile.key({ input: { id } }) });
    },
  );
  // Read only once answered, as `data` would suspend the page before; nothing reads them again, so
  // the answers need no keeping through a later read.
  const inputs = createMemo(() => (inputsRead.dataUpdatedAt ? inputsRead.data : undefined));
  const agent = createMemo(() => (agentRead.dataUpdatedAt ? agentRead.data : undefined));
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
      <div class={cn("record-with-aside", compares() && "job-compares")}>
        <div class="job-head record-sections">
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
        {/* What the job was given stays where it is in the document when the job ends, and its
            elements stay the same ones: the Output arrives before them and the page's styles move
            them beside it, so the browser keeps a reader's place in them, a file they opened and
            a text they unfolded. */}
        <Show when={kept()}>
          <div class="job-compare">
            <Show when={compares()}>
              <div class="job-answer record-sections">
                <Show when={output()} keyed>
                  {(text) => <JobOutputOrFailure text={text} />}
                </Show>
                <Show when={artifacts().length > 0}>
                  <JobArtifacts jobId={job().id} artifacts={artifacts()} />
                </Show>
              </div>
            </Show>
            <div class="job-given record-sections">
              <Show
                when={inputs()}
                keyed
                fallback={
                  <GivenUnread
                    part="input"
                    failure={inputsRead.isError ? inputsRead.error : undefined}
                    onRetry={() => void inputsRead.refetch()}
                  />
                }
              >
                {(given) => (
                  <>
                    <Show when={given.input} keyed>
                      {(text) => <JobInput text={text} />}
                    </Show>
                    <Show when={given.files.length > 0}>
                      <JobInputFiles
                        jobId={job().id}
                        files={given.files}
                        shownUnasked={compares()}
                      />
                    </Show>
                  </>
                )}
              </Show>
            </div>
            <Show when={job().batchId}>
              <div class="job-told record-sections">
                <Show
                  when={agent()}
                  keyed
                  fallback={
                    <GivenUnread
                      part="instructions"
                      failure={agentRead.isError ? agentRead.error : undefined}
                      onRetry={() => void agentRead.refetch()}
                    />
                  }
                >
                  {(told) => (
                    <JobInstructions
                      instructions={told.instructions}
                      outputSchema={told.outputContract.schema}
                    />
                  )}
                </Show>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={compares()}>
          <div class="record-sections">{limits()}</div>
        </Show>
        <JobFacts job={job()} readAt={read.dataUpdatedAt} />
        <Show when={!job().deletedAt}>
          <JobTimeline job={job()} running={running()} events={jobEvents} groups={groups()} />
        </Show>
      </div>
    </Show>
  );
}
