import { Activity } from "@lucide/solid";
import { Link, useLocation } from "@tanstack/solid-router";
import { JOB_PAUSED, JOB_RECOVERED, JOB_RESUMED, JOB_SUCCEEDED, type Job } from "contract";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createStore,
  flush,
  getOwner,
  runWithOwner,
  until,
} from "solid-js";

import { Button } from "~/components/ui/button";
import { Empty } from "~/components/ui/empty";
import { Skeleton } from "~/components/ui/skeleton";

import { failureDetailSuffix, hubFailureDetail } from "../api-client.ts";
import { buttonClass } from "../button.ts";
import { focusIfLost } from "../form.ts";
import { DAY_YEAR, TIME_SECONDS, formatCount, plural } from "../format.ts";
import type { ReadJobEvent } from "../job-event-record.ts";
import type { JobEvents, PagingDirection } from "../job-events.ts";
import type { JobEventGroups } from "../job-runs.ts";
import { FailedReadNotice } from "./FailedReadNotice.tsx";
import { Instant } from "./Instant.tsx";
import { JobEventRow } from "./JobEventRow.tsx";
import { RunHeading } from "./JobRun.tsx";
import { Notice } from "./Notice.tsx";

function linkTo(id?: number) {
  return id === undefined ? null : document.getElementById(`event-${id}`);
}

function isShown(id: number) {
  return !!linkTo(id)?.getClientRects().length;
}

function firstShownNumber(events: readonly { id: number }[]) {
  return linkTo(events.find((event) => isShown(event.id))?.id);
}

/** Whether the member has gone on to another control since `focused` had the focus. */
function movedFocusFrom(focused: Element | null) {
  const active = document.activeElement;
  return (
    active !== focused &&
    active !== document.body &&
    !!active?.checkVisibility({ visibilityProperty: true })
  );
}

function reveal(target: HTMLElement | null) {
  target?.scrollIntoView({ block: "center" });
  target?.focus({ preventScroll: true });
}

type FollowLink = (event: MouseEvent & { currentTarget: HTMLAnchorElement }) => void;

function JumpGroup(props: {
  name: string;
  multiple: string;
  rows: ReadJobEvent[];
  content?: boolean;
  onFollow: FollowLink;
}) {
  return (
    <Show when={props.rows.length}>
      <span class={{ "jump-content": !!props.content }}>
        {formatCount(props.rows.length)} {plural(props.rows.length, props.name, props.multiple)}:
        <For each={props.rows} keyed={(row) => row.id}>
          {(row) => (
            <>
              {" "}
              <a
                class="stands-alone justify-center gap-1"
                href={`#event-${row().id}`}
                aria-label={`${props.name}, Event ${row().id}`}
                onClick={props.onFollow}
              >
                {row().id}
              </a>
            </>
          )}
        </For>
      </span>
    </Show>
  );
}

function firstAddedItem(previous: number | undefined, lastAdded: number | undefined) {
  const end = linkTo(lastAdded)?.closest("li");
  if (!end) return null;
  let item = linkTo(previous)?.closest("li")?.nextElementSibling;
  while (item instanceof HTMLElement) {
    if (item.getClientRects().length)
      return item.querySelector<HTMLAnchorElement>('a[id^="event-"]') ?? item;
    if (item === end) break;
    item = item.nextElementSibling;
  }
  return null;
}

function PageEdge(props: {
  direction: PagingDirection;
  events: JobEvents;
  read: (direction: PagingDirection) => Promise<HTMLElement | null>;
  jump: (button: HTMLElement) => Promise<void>;
  timeline: () => HTMLOListElement | undefined;
}) {
  const earlier = () => props.direction === "earlier";
  const hasPage = () => props.events.hasPage(props.direction);
  const error = () => props.events.pageError(props.direction);
  const retryJump = () => error()?.jump;
  const errorDetail = () => {
    const failure = error();
    return failure ? failureDetailSuffix(hubFailureDetail(failure.error)) : "";
  };
  const jumpLabel = () => (earlier() ? "Start" : "Latest");
  const usedUp = () => props.events.usedUp(props.direction) && !retryJump();
  let box: HTMLDivElement | undefined;
  async function read(button: HTMLElement) {
    const hadFocus = document.activeElement === button;
    const firstAdded = await props.read(props.direction);
    const active = document.activeElement;
    if (
      hadFocus &&
      box?.isConnected &&
      (active === button || !active || active === document.body)
    ) {
      const target = firstAdded ?? (usedUp() ? (earlier() ? box : props.timeline()) : null);
      target?.focus({ preventScroll: true });
    }
  }
  return (
    <Show when={hasPage() || usedUp() || error()}>
      <div
        class="events-edge-note grid border-t py-2 aria-hidden:invisible"
        tabindex={earlier() && usedUp() ? "-1" : undefined}
        aria-hidden={!earlier() && usedUp() ? "true" : undefined}
        ref={(el) => {
          box = el;
        }}
      >
        <div
          class="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3 aria-hidden:invisible"
          aria-hidden={usedUp() ? "true" : undefined}
        >
          <Show
            when={error()}
            fallback={
              <p class="self-center">
                {earlier() ? "Earlier Events are not shown." : "Later Events are not shown."}
              </p>
            }
          >
            <Notice role="alert">
              {error()?.jump
                ? `${jumpLabel()} failed`
                : `The ${props.direction} Events could not be read`}
              {errorDetail()}
            </Notice>
          </Show>
          <Button
            variant="outline"
            id={`events-${props.direction}-button`}
            disabled={props.events.isReadingPage()}
            focusableWhenDisabled
            onClick={(e) => (retryJump() ? props.jump(e.currentTarget) : read(e.currentTarget))}
          >
            {retryJump() ? jumpLabel() : `Show ${props.direction} Events`}
          </Button>
        </div>
        <Show when={earlier() && usedUp()}>
          <p class="self-center">There are no earlier Events.</p>
        </Show>
      </div>
    </Show>
  );
}

const MOMENTS: ReadonlySet<string> = new Set([JOB_PAUSED, JOB_RESUMED, JOB_RECOVERED]);

export function JobTimeline(props: {
  job: Job;
  running: boolean;
  events: JobEvents;
  groups: JobEventGroups;
}) {
  const events = props.events;
  const rows = () => props.groups.events;
  const last = () => rows().at(-1);
  const running = () => props.running && events.isAtLatest();
  let timeline: HTMLOListElement | undefined;
  let heading: HTMLHeadingElement | undefined;
  let everything: HTMLInputElement | undefined;
  const [addition, setAddition] = createSignal<{ newest?: number; sentence: string }>();
  let endMarker: HTMLDivElement | undefined;
  const arrivals = events.liveEvents;
  const [unread, setUnread] = createSignal<readonly { id: number }[]>([]);
  let seenThrough = 0;
  const eventsFailureDetail = () => {
    const failure = events.failure();
    return failure ? hubFailureDetail(failure.error) : "";
  };
  const newestUnreadTime = () => {
    const id = unread().at(-1)?.id;
    return rows().findLast((row) => row.id === id)?.at;
  };

  // Each observation belongs to the arrivals already laid out. A burst can move the live row
  // completely off a phone screen, even while it was visible throughout the preceding poll.
  createEffect(
    () => arrivals().at(-1)?.id ?? 0,
    (newest) => {
      if (!newest) {
        seenThrough = 0;
        setUnread([]);
      }
      if (!endMarker || !newest) return undefined;
      const observer = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) seenThrough = newest;
        setUnread(arrivals().filter((row) => row.id > seenThrough && row.id <= newest));
      });
      observer.observe(endMarker);
      return () => observer.disconnect();
    },
  );

  function goToEnd() {
    reveal(document.getElementById("latest") ?? endMarker ?? null);
  }
  async function jump(toStart: boolean, button: HTMLElement) {
    const focused = document.activeElement;
    const side = toStart ? "earlier" : "later";
    const needsRead =
      (toStart ? events.hasPage("earlier") : !events.isAtLatest()) || events.pageError(side)?.jump;
    const reached =
      !needsRead || (toStart ? await events.readFromStart() : await events.readLatest());
    flush();
    if (!timeline?.isConnected) return;
    if (!reached) {
      if (!button.isConnected) focusIfLost(document.getElementById(`events-${side}-button`));
      return;
    }
    setAddition(undefined);
    if (movedFocusFrom(focused)) return;
    if (toStart) reveal(firstShownNumber(rows()) ?? heading ?? null);
    else goToEnd();
  }

  // Each row follows the choice for all, also when it loads later, until the member opens or closes it.
  const [disclosures, setDisclosures] = createStore<{
    all: boolean;
    rows: Record<number, boolean>;
  }>({ all: false, rows: {} });
  const setOpen = (id: number, open: boolean) =>
    setDisclosures((draft) => {
      draft.rows[id] = open;
    });
  const linkedId = useLocation({
    select: ({ hash }) => {
      const id = /^event-([1-9]\d*)$/.exec(hash)?.[1];
      return id === undefined ? undefined : Number(id);
    },
  });

  /** Reads on until the linked Event is loaded, then opens it and, unless it was on the page, goes to it. */
  async function openLinked(id: number, signal: AbortSignal) {
    const focused = document.activeElement;
    // For an Event on the page, the browser and the router have the scroll: to it, or on Back to
    // where the reader was.
    const wasShown = isShown(id);
    for (;;) {
      // An initial history error has no rows yet. The next poll may recover the linked Event.
      await until(() => (rows().length > 0 || events.isAtLatest()) && !events.isReadingPage(), {
        signal,
      });
      if (!rows().length) return;
      const side =
        id < (rows()[0]?.id ?? id) ? "earlier" : id > (last()?.id ?? id) ? "later" : undefined;
      if (!side || !events.hasPage(side)) break;
      const edge = () => (side === "earlier" ? rows()[0]?.id : last()?.id);
      const previous = edge();
      if (!(await events.readPage(side))) {
        // Resume after the reader retries the failed page, even when the link is several pages away.
        await until(() => edge() !== previous, { signal });
      }
      flush();
    }
    if (!rows().some((row) => row.id === id)) return;
    setOpen(id, true);
    flush();
    if (!isShown(id) && everything) everything.checked = true;
    if (!wasShown && !movedFocusFrom(focused)) reveal(linkTo(id));
  }
  const owner = getOwner();
  createEffect(linkedId, (id) => {
    if (id === undefined) return undefined;
    const left = new AbortController();
    // Solid warns when the first `until` creates a reactive primitive directly in an effect callback.
    runWithOwner(owner, () => openLinked(id, left.signal)).catch((error: unknown) => {
      if (!left.signal.aborted) throw error;
    });
    return () => left.abort();
  });
  // Following a link to the address already shown changes nothing for the effect above.
  const openFollowed: FollowLink = ({ currentTarget }) => {
    const id = linkedId();
    if (id !== undefined && currentTarget.hash === `#event-${id}`) setOpen(id, true);
  };

  async function extend(direction: PagingDirection) {
    const previous = last()?.id;
    const page = await events.readPage(direction);
    flush();
    if (!page || !timeline?.isConnected) return null;
    const count = page.events.length;
    setAddition({
      newest: last()?.id,
      sentence: `${formatCount(count)} ${direction} ${plural(count, "Event", "Events")} added.`,
    });
    return direction === "later" ? firstAddedItem(previous, page.events.at(-1)?.id) : null;
  }

  const readCount = () => {
    const count = formatCount(rows().length);
    const range = events.isAtLatest()
      ? events.hasPage("earlier")
        ? "The latest "
        : "All "
      : events.hasPage("earlier")
        ? ""
        : "The first ";
    const total = `${range}${count} read`;
    const added = addition();
    return added && added.newest === last()?.id ? `${added.sentence} ${total}.` : total;
  };
  const moments = createMemo(() => rows().filter((row) => row.lifecycle && MOMENTS.has(row.kind)));
  const subAgents = createMemo(() => rows().filter((row) => row.ownerId !== undefined));
  const compactions = createMemo(() => rows().filter((row) => row.kind === "pi.compaction"));
  const errors = createMemo(() => rows().filter((row) => row.isError));
  return (
    <section class="tl notice-flow min-w-0 border-t" aria-labelledby="job-events">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
        <h2
          id="job-events"
          tabindex="-1"
          ref={(el) => {
            heading = el;
          }}
        >
          Events
        </h2>
        <Show when={rows().length}>
          {/* Keep the controls in place for “100 earlier Events added. The latest 200 read.” */}
          <span class="w-80 max-w-full text-xs text-muted-foreground" role="status">
            {readCount()}
          </span>
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2 sm:ms-auto">
            <Button
              variant="outline"
              onClick={() =>
                setDisclosures((draft) => {
                  draft.all = !draft.all;
                  draft.rows = {};
                })
              }
            >
              {disclosures.all ? "Collapse all" : "Expand all"}
            </Button>
            <fieldset class="flex flex-wrap gap-x-4">
              <legend class="sr-only">Which Events</legend>
              <label class="check">
                <input
                  type="radio"
                  name="event-kinds"
                  checked
                  ref={(el) => {
                    everything = el;
                  }}
                />
                Everything
              </label>
              <label class="check">
                <input class="view-records" type="radio" name="event-kinds" />
                Runner’s records and errors
              </label>
            </fieldset>
          </div>
        </Show>
      </div>
      <Show when={events.failure()}>
        <FailedReadNotice
          what="The Events"
          detail={eventsFailureDetail()}
          failedAt={events.failure()?.failedAt}
          readAt={events.failure()?.readAt}
        />
        <Show when={!rows().length && events.failure()?.follower}>
          <Button
            variant="outline"
            disabled={events.isReadingPage()}
            focusableWhenDisabled
            onClick={(e) => jump(false, e.currentTarget)}
          >
            Latest
          </Button>
        </Show>
      </Show>
      <Show when={events.isLoading()}>
        <div class="space-y-2" aria-busy="true">
          <Skeleton class="h-3" />
          <Skeleton class="h-3 w-24" />
          <Skeleton class="h-3 w-[70%]" />
        </div>
        <p class="sr-only" role="status">
          Loading Events
        </p>
      </Show>
      <Show
        when={
          !rows().length &&
          !events.isLoading() &&
          !events.failure() &&
          !events.pageError("earlier") &&
          !events.pageError("later")
        }
      >
        <Empty>
          <h3>
            {props.job.status === "cancelled" && !props.job.startedAt
              ? "No Events: it ended before it started."
              : "No Events yet"}
          </h3>
          <Show when={props.job.status === "queued" && !props.job.startedAt}>
            <Link class={buttonClass({ variant: "outline" })} to="/runners">
              See which Runners are connected
            </Link>
          </Show>
        </Empty>
      </Show>
      <PageEdge
        direction="earlier"
        jump={(button) => jump(true, button)}
        events={events}
        read={extend}
        timeline={() => timeline}
      />
      <Show when={rows().length}>
        <nav
          class="jump-row flex flex-wrap items-center gap-x-3 gap-y-2 border-t py-2 touch:gap-y-0"
          aria-label="Go to a moment of the job"
        >
          <span class="text-xs">Go to</span>
          <Button
            variant="outline"
            disabled={events.isReadingPage()}
            focusableWhenDisabled
            onClick={(e) => jump(true, e.currentTarget)}
          >
            Start
          </Button>
          <For each={moments()} keyed={(row) => row.id}>
            {(row) => (
              <a
                class="stands-alone justify-center gap-1"
                href={`#event-${row().id}`}
                onClick={openFollowed}
              >
                {row().lifecycle?.label}{" "}
                <Show when={row().at}>
                  {(at) => <Instant value={at()} format={TIME_SECONDS} />}
                </Show>
              </a>
            )}
          </For>
          <JumpGroup
            name="sub-agent"
            multiple="sub-agents"
            rows={subAgents()}
            content
            onFollow={openFollowed}
          />
          <JumpGroup
            name="compaction"
            multiple="compactions"
            rows={compactions()}
            content
            onFollow={openFollowed}
          />
          <JumpGroup name="error" multiple="errors" rows={errors()} onFollow={openFollowed} />
          <Button
            variant="outline"
            disabled={events.isReadingPage()}
            focusableWhenDisabled
            onClick={(e) => jump(false, e.currentTarget)}
          >
            Latest
          </Button>
        </nav>
      </Show>
      <ol
        aria-labelledby="job-events"
        tabindex="-1"
        ref={(el) => {
          timeline = el;
        }}
      >
        <For each={rows()} keyed={(row) => row.id}>
          {(row) => (
            <>
              {/* Read directly: going to Latest can drop the Event before, and this line with it. */}
              <Show when={props.groups.dayLines.has(row().id) && row().at}>
                <li class="border-t bg-muted p-2 font-semibold" tabindex="-1">
                  <Instant value={row().at} format={DAY_YEAR} />
                </li>
              </Show>
              <Show when={props.groups.headings.get(row().id)}>
                {(run) => (
                  <RunHeading
                    run={run()}
                    shortRunId={props.groups.shortRunIds.get(row().runId ?? "")}
                    running={running() && props.groups.currentRun === run()}
                  />
                )}
              </Show>
              <JobEventRow
                row={row()}
                open={disclosures.rows[row().id] ?? disclosures.all}
                onOpenChange={(open) => setOpen(row().id, open)}
                onFollow={openFollowed}
                shortRunId={props.groups.shortRunIds.get(row().runId ?? "")}
                subAgent={props.groups.subAgents.has(row().conversationId ?? 0)}
                currentOutput={
                  props.job.status === "succeeded" &&
                  events.isAtLatest() &&
                  row().kind === JOB_SUCCEEDED &&
                  props.job.output !== undefined &&
                  !rows().some(
                    (other) =>
                      other.id > row().id &&
                      (other.kind === JOB_RESUMED || other.kind === JOB_SUCCEEDED),
                  )
                }
              />
            </>
          )}
        </For>
        <Show when={running()}>
          <li class="border-t border-live bg-muted p-3 wrap-anywhere" id="latest" tabindex="-1">
            <Activity class="text-live" /> Still running.{" "}
            <Link to="." hash="job-activity">
              Latest activity
            </Link>{" "}
            is at the top of this page.
          </li>
        </Show>
      </ol>
      <div
        role="group"
        aria-label="End of Events"
        tabindex="-1"
        ref={(el) => {
          endMarker = el;
        }}
      />
      <PageEdge
        direction="later"
        jump={(button) => jump(false, button)}
        events={events}
        read={extend}
        timeline={() => timeline}
      />
      <div
        role="status"
        aria-atomic="true"
        class="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 border-t border-input bg-background px-3 py-2 empty:border-0 empty:p-0"
      >
        <Show when={unread().length}>
          <>
            <span>
              <strong>
                {formatCount(unread().length)} new {plural(unread().length, "Event", "Events")}
              </strong>{" "}
              below
              <Show when={newestUnreadTime()}>
                , Event {unread().at(-1)?.id} at{" "}
                <Instant value={newestUnreadTime()} format={TIME_SECONDS} />
              </Show>
              .
            </span>
            <button
              class={buttonClass({ variant: "outline" })}
              type="button"
              onClick={() => {
                const firstNew = firstShownNumber(unread());
                if (firstNew) reveal(firstNew);
                else goToEnd();
              }}
            >
              Go to them
            </button>
          </>
        </Show>
      </div>
    </section>
  );
}
