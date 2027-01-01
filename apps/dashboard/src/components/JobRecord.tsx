import { useQuery } from "@tanstack/solid-query";
import { Link } from "@tanstack/solid-router";
import {
  FAILURE_MESSAGE_MAX_LENGTH,
  FINAL_JOB_STATUSES,
  JOB_RESUMED,
  JOB_STARTED,
  type Artifact,
  type Job,
} from "contract";
import { For, Show, createMemo, latest } from "solid-js";

import { cn } from "~/lib/utils";

import { duration, spokenDuration } from "../duration.ts";
import { formatBytes } from "../format-bytes.ts";
import {
  DATE_TIME_SECONDS,
  TIME_SECONDS,
  USD_BUDGET,
  formatCount,
  formatUsd,
  timeZoneNote,
} from "../format.ts";
import type { TimedEvent } from "../job-runs.ts";
import { orpc } from "../query.ts";
import { shortIds } from "../short-ids.ts";
import { CopyButton } from "./CopyButton.tsx";
import { Instant, LastContact } from "./Instant.tsx";
import { JobSubmitter, RunnerReference } from "./JobReferences.tsx";
import { ModelFacts } from "./ModelFacts.tsx";
import { RecordLabels } from "./RecordDetails.tsx";
import { TextPreview } from "./TextPreview.tsx";
import { ToolCallsLedger } from "./ToolCallsLedger.tsx";

export function JobFacts(props: { job: Job; readAt: number; class?: string }) {
  const runners = useQuery(() => orpc.runners.list.queryOptions());
  // Through `latest`, as the job page reads its job: the hub strip polls this list.
  const listed = createMemo(() =>
    runners.dataUpdatedAt ? latest(() => runners.data.map((runner) => runner.id)) : [],
  );
  const runnerId = createMemo(() => {
    const id = props.job.runner?.id;
    if (!id) return undefined;
    return shortIds([...listed(), id]).get(id);
  });
  return (
    <aside class={cn("facts-aside", props.class)} aria-labelledby="job-facts">
      <h2 id="job-facts">The job</h2>
      <dl>
        <dt>ID</dt>
        <dd class="font-mono select-all">{props.job.id}</dd>
        <Show when={props.job.customId} keyed>
          {(name) => (
            <>
              <dt>Custom ID</dt>
              <dd class="font-mono whitespace-break-spaces">{name}</dd>
            </>
          )}
        </Show>
        <Show when={props.job.batchId} keyed>
          {(batch) => (
            <>
              <dt>Batch</dt>
              <dd>
                <Link class="font-mono stands-alone" to="/batches/$id" params={{ id: batch }}>
                  {batch}
                </Link>{" "}
                <Link class="stands-alone" to="/jobs" search={{ batchId: batch }}>
                  its jobs
                </Link>
              </dd>
            </>
          )}
        </Show>
        <Show when={props.job.submitter} keyed>
          {(sender) => (
            <>
              <dt>Submitter</dt>
              <dd>
                <JobSubmitter submitter={sender} />
              </dd>
            </>
          )}
        </Show>
        <RecordLabels labels={props.job.labels} />
        <Show when={props.job.batchId} keyed>
          {(batch) => <ModelFacts batchId={batch} />}
        </Show>
        <Show when={!props.job.deletedAt}>
          <dt>Runner</dt>
          <dd>
            <Show
              when={props.job.runner}
              fallback={
                props.job.startedAt ||
                (props.job.status === "failed" && props.job.failure.reason === "runnerRemoved")
                  ? "Removed"
                  : "None"
              }
            >
              {/* Read directly: each poll changes when the Runner was last seen, and its link keeps
                  the focus. */}
              <RunnerReference
                linked
                runner={props.job.runner}
                shortId={runnerId() ?? props.job.runner?.id}
              />
              <span class="note">
                last seen <LastContact at={props.job.runner?.lastSeenAt} readAt={props.readAt} />
              </span>
            </Show>
          </dd>
        </Show>
        <dt>Created</dt>
        <dd>
          <Instant value={props.job.createdAt} format={DATE_TIME_SECONDS} />
        </dd>
        <Show when={props.job.startedAt}>
          {(at) => (
            <>
              <dt>Started</dt>
              <dd>
                <Instant value={at()} format={DATE_TIME_SECONDS} />
              </dd>
            </>
          )}
        </Show>
        {/* Read directly: a resume clears these, and each poll brings a new Date. */}
        <Show when={props.job.endedAt}>
          <dt>Ended</dt>
          <dd>
            <Instant value={props.job.endedAt} format={DATE_TIME_SECONDS} />
          </dd>
        </Show>
        <Show when={props.job.detailsExpireAt}>
          <dt>Input, files and Events kept until</dt>
          <dd>
            <Instant value={props.job.detailsExpireAt} format={DATE_TIME_SECONDS} />
          </dd>
        </Show>
        <Show when={props.job.lastReportedAt}>
          <dt>Last recorded report</dt>
          <dd>
            <Instant value={props.job.lastReportedAt} format={DATE_TIME_SECONDS} />
          </dd>
        </Show>
        <Show when={props.job.deletedAt}>
          {(at) => (
            <>
              <dt>Deleted</dt>
              <dd>
                <Instant value={at()} format={DATE_TIME_SECONDS} />
              </dd>
            </>
          )}
        </Show>
      </dl>
      <p class="note mt-2">{timeZoneNote()}</p>
    </aside>
  );
}

export function JobLimits(props: { job: Job; resumeOffered: boolean; countFrom?: TimedEvent }) {
  const cost = () => props.job.usage.cost.totalUsd;
  const suffix = () =>
    !FINAL_JOB_STATUSES.includes(props.job.status) || props.resumeOffered ? " so far" : "";
  const measured = createMemo(() => {
    const start = props.countFrom;
    const report = props.job.lastReportedAt;
    if (!start || props.job.status !== "running" || !report) return undefined;
    // The Runner timestamps the opening Event. The hub timestamps receipt of the report.
    return { start, seconds: Math.max(0, (report.getTime() - start.at.getTime()) / 1000) };
  });
  // The count is new on each report, so its Show's child reads it directly.
  const counted = () => measured()?.seconds ?? 0;
  const countedFrom = () => measured()?.start;
  const recountedFrom = () => (countedFrom()?.kind === JOB_STARTED ? undefined : countedFrom());
  const timesOutAt = () => {
    const from = countedFrom();
    const limit = props.job.runTimeoutSeconds;
    return from && limit ? new Date(from.at.getTime() + limit * 1000) : undefined;
  };
  return (
    <section class="record-section" aria-labelledby="job-limits">
      <h2 id="job-limits">
        {props.job.deletedAt ? "Usage" : props.job.startedAt ? "Limits and usage" : "Limits"}
      </h2>
      <div class="grid gap-4 sm:grid-cols-2">
        <div class="min-w-0">
          <Show when={props.job.modelBudgetUsd} keyed>
            {(budget) => (
              <>
                <h3>
                  Model budget <span class="unit">over its life</span>
                </h3>
                <p class="font-mono text-lg wrap-anywhere">
                  {USD_BUDGET.format(budget)} <span class="unit">USD</span>
                  <Show when={cost() >= budget}>
                    <span class="unit"> Budget reached</span>
                  </Show>
                </p>
                <Show when={props.job.startedAt}>
                  <meter
                    class="my-2"
                    aria-label="Model budget used"
                    max={budget}
                    value={Math.min(cost(), budget)}
                    aria-valuetext={`${formatUsd(cost())} of ${USD_BUDGET.format(budget)} USD, estimated`}
                  />
                </Show>
              </>
            )}
          </Show>
          <Show when={props.job.startedAt}>
            <dl>
              <dt>Cost{suffix()}</dt>
              <dd class="font-mono">
                {formatUsd(cost())} <span class="unit">USD, est.</span>
              </dd>
              <dt>Tokens{suffix()}</dt>
              <dd class="font-mono">{formatCount(props.job.usage.totalTokens)}</dd>
            </dl>
            <ToolCallsLedger calls={props.job.toolCalls} />
          </Show>
        </div>
        <Show when={props.job.runTimeoutSeconds} keyed>
          {(limit) => (
            <div class="min-w-0">
              <h3>
                Run timeout <span class="unit">each run</span>
              </h3>
              <p class="font-mono text-lg wrap-anywhere">{duration(limit)}</p>
              <Show when={measured()}>
                <meter
                  class="my-2"
                  aria-label="Run timeout counted so far"
                  max={limit}
                  value={Math.min(counted(), limit)}
                  aria-valuetext={`about ${spokenDuration(counted())} of ${spokenDuration(limit)} at the report`}
                />
                <dl>
                  <dt>Counted so far</dt>
                  <dd class="font-mono">about {duration(counted())} at the report</dd>
                  <dt>Times out at about</dt>
                  <dd class="font-mono">
                    <Instant value={timesOutAt()} format={TIME_SECONDS} />
                  </dd>
                </dl>
                <Show when={recountedFrom()}>
                  <p class="note">
                    Counted from <Instant value={recountedFrom()?.at} format={TIME_SECONDS} />
                    {recountedFrom()?.kind === JOB_RESUMED
                      ? ", its resume."
                      : ", its Runner’s restart."}
                  </p>
                </Show>
              </Show>
            </div>
          )}
        </Show>
      </div>
    </section>
  );
}

export function JobOutputOrFailure(props: { text: string; failure?: boolean }) {
  const title = () => (props.failure ? "Failure message" : "Output");
  return (
    <section class="record-section" aria-labelledby="output-or-failure">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="output-or-failure">{title()}</h2>
        <Show when={!props.failure}>
          <CopyButton label="Copy Output" text={props.text} />
        </Show>
      </div>
      <Show when={props.failure && props.text.length === FAILURE_MESSAGE_MAX_LENGTH}>
        <p class="note">This message reached the maximum stored length.</p>
      </Show>
      <TextPreview
        id="output-or-failure-text"
        text={props.text}
        label={title()}
        // The Output is what the reader came for: it shows whole unless it is long.
        lines={props.failure ? 8 : 30}
        wraps
        wholeTextLabel={props.failure ? "Show the whole message" : undefined}
      />
    </section>
  );
}

/** Where the hub serves one of the job's files, on the page's own origin. */
export function jobFileAddress(jobId: string, folder: "artifacts" | "inputs", path: string) {
  return `/jobs/${jobId}/${folder}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** The files a succeeded job's agent left for the caller, each a link that downloads it. */
export function JobArtifacts(props: { jobId: string; artifacts: readonly Artifact[] }) {
  return (
    <section class="record-section" aria-labelledby="artifacts">
      <h2 id="artifacts">Artifacts</h2>
      <ul class="flex flex-col gap-1">
        <For each={props.artifacts} keyed={(artifact) => artifact.path}>
          {(artifact) => (
            <li class="flex justify-between gap-3">
              <a
                class="stands-alone font-mono wrap-anywhere"
                // The hub serves an artifact always as an attachment.
                href={jobFileAddress(props.jobId, "artifacts", artifact().path)}
                download
              >
                {artifact().path}
              </a>{" "}
              <span class="whitespace-nowrap">{formatBytes(artifact().sizeBytes)}</span>
            </li>
          )}
        </For>
      </ul>
    </section>
  );
}
