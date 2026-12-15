import type { JSX } from "@solidjs/web";
import { Link } from "@tanstack/solid-router";
import type { UsageGroupBy, UsageReport } from "contract";
import { For, Repeat, Show, createMemo } from "solid-js";

import { Skeleton } from "~/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "~/components/ui/table";

import { formatCount, formatUsd, plural, UTC_DAY, UTC_WEEKDAY } from "../format.ts";
import { shortIds } from "../short-ids.ts";
import { groupings, usageGrouping } from "../usage-grouping.ts";
import { JobSubmitter, RunnerReference, submitterName } from "./JobReferences.tsx";
import { STATUS_WORDS } from "./JobStatus.tsx";

type Figures = Pick<UsageReport, "jobEnds" | "usage">;

function renderRows<Row extends Figures>(groups: () => Row[], name: (row: Row) => JSX.Element) {
  const largest = () => groups()[0]?.usage.cost.totalUsd;
  return (
    <For each={groups()}>
      {(row) => (
        <TableRow>
          <TableHead scope="row" class="w-full max-w-0 font-normal wrap-anywhere whitespace-normal">
            {name(row)}
          </TableHead>
          <FigureCells figures={row} largest={largest()} />
        </TableRow>
      )}
    </For>
  );
}

function groupRows(report: UsageReport) {
  switch (report.groupBy) {
    case undefined:
      return null;
    case "batch":
      // A Batch cannot be deleted, so its recorded ID still opens its page.
      return renderRows(
        () => report.groups,
        ({ batchId }) => (
          <Link
            class="font-mono cut stands-alone"
            title={batchId}
            to="/batches/$id"
            params={{ id: batchId }}
          >
            {batchId}
          </Link>
        ),
      );
    case "status":
      return renderRows(
        () => report.groups,
        ({ status }) => STATUS_WORDS[status],
      );
    case "runner": {
      const ids = createMemo(() =>
        shortIds(report.groups.flatMap(({ runner }) => (runner ? [runner.id] : []))),
      );
      return renderRows(
        () => report.groups,
        ({ runner }) =>
          runner === null ? (
            "No Runner: ended before one started them"
          ) : (
            <RunnerReference linked runner={runner} shortId={ids().get(runner.id) ?? runner.id} />
          ),
      );
    }
    case "submitter": {
      const ids = createMemo(() => shortIds(report.groups.map(({ submitter }) => submitter.id)));
      return renderRows(
        () => report.groups,
        ({ submitter }) => (
          <>
            <JobSubmitter submitter={submitter} />{" "}
            <Show
              when={report.groups.some(
                ({ submitter: other }) =>
                  other.id !== submitter.id && submitterName(other) === submitterName(submitter),
              )}
            >
              <span class="sid" title={submitter.id}>
                {ids().get(submitter.id)}
              </span>
            </Show>
          </>
        ),
      );
    }
    default: {
      const label = usageGrouping(report.groupBy).labelKey;
      return renderRows(
        () => report.groups,
        ({ labelValue }) =>
          labelValue === null ? (
            <>
              Jobs without the Label <code>{label}</code>
            </>
          ) : (
            <code class="whitespace-pre-wrap">{JSON.stringify(labelValue)}</code>
          ),
      );
    }
  }
}

function FigureCells(props: { figures: Figures; largest?: number }) {
  return (
    <>
      <TableCell class="text-end">{formatCount(props.figures.jobEnds)}</TableCell>
      <TableCell class="text-end">{formatCount(props.figures.usage.totalTokens)}</TableCell>
      <TableCell class="text-end">{formatUsd(props.figures.usage.cost.totalUsd)}</TableCell>
      <TableCell class="hidden w-32 @lg:table-cell">
        <Show when={props.largest !== undefined && props.figures.usage.cost.totalUsd > 0}>
          <meter
            min={0}
            max={props.largest}
            value={props.figures.usage.cost.totalUsd}
            aria-label="Cost against the largest row"
          />
        </Show>
      </TableCell>
    </>
  );
}

function Ledger(props: {
  id: string;
  heading: JSX.Element;
  column: JSX.Element;
  footer: string;
  total?: Figures;
  children: JSX.Element;
}) {
  return (
    <section class="@container min-w-0 border-t pt-2">
      <h2 id={props.id} class="wrap-anywhere">
        {props.heading}
      </h2>
      <Table
        class="by-cost @max-sm:text-xs @max-sm:[&_:is(th,td)]:px-0.5"
        aria-labelledby={props.id}
        aria-busy={props.total ? undefined : "true"}
      >
        <TableHeader>
          <TableRow>
            <TableHead scope="col" class="wrap-anywhere whitespace-normal">
              {props.column}
            </TableHead>
            <TableHead scope="col" class="text-end">
              Job ends
            </TableHead>
            <TableHead scope="col" class="text-end">
              Tokens
            </TableHead>
            <TableHead scope="col" class="text-end">
              Cost <span class="unit block">USD, est.</span>
            </TableHead>
            <TableHead scope="col" class="hidden w-32 @lg:table-cell">
              Against the largest
            </TableHead>
          </TableRow>
        </TableHeader>
        <Show
          when={props.total}
          fallback={
            <TableBody>
              <Repeat count={8}>
                {() => (
                  <TableRow aria-hidden="true">
                    <TableCell colspan={5}>
                      <Skeleton class="h-3" />
                    </TableCell>
                  </TableRow>
                )}
              </Repeat>
            </TableBody>
          }
        >
          {props.children}
        </Show>
        <Show when={props.total} keyed>
          {(total) => (
            <TableFooter>
              <TableRow>
                <TableHead scope="row" class="wrap-anywhere whitespace-normal">
                  {props.footer}
                </TableHead>
                <FigureCells figures={total} />
              </TableRow>
            </TableFooter>
          )}
        </Show>
      </Table>
    </section>
  );
}

export function UsageLedgers(props: {
  pendingGroupBy?: UsageGroupBy;
  report?: UsageReport;
  showYears?: boolean;
}) {
  const years = createMemo(() =>
    Array.from(Map.groupBy(props.report?.days ?? [], (day) => day.date.slice(0, 4))),
  );
  const dayCount = () => props.report?.days.length ?? 0;
  const groupBy = () => (props.report ? props.report.groupBy : props.pendingGroupBy);
  // Only the visual scale compares days here. Every printed figure comes from the report.
  const largestDay = createMemo(() =>
    Math.max(0, ...(props.report?.days ?? []).map((day) => day.usage.cost.totalUsd)),
  );
  return (
    <div class="mt-4 grid grid-cols-[repeat(auto-fit,minmax(min(100%,30rem),1fr))] items-start gap-12">
      <Show when={groupBy()} keyed>
        {(by) => {
          const { by: kind, labelKey } = usageGrouping(by);
          const words = groupings[kind];
          return (
            <Ledger
              id="usage-groups"
              heading={
                <>
                  {words.heading}{" "}
                  <Show when={labelKey} keyed>
                    {(key) => <code>{key}</code>}
                  </Show>
                </>
              }
              column={
                <>
                  {words.column}{" "}
                  <Show when={labelKey} keyed>
                    {(key) => <code>{key}</code>}
                  </Show>
                </>
              }
              footer="Total"
              total={props.report}
            >
              <TableBody>
                <Show when={props.report} keyed>
                  {groupRows}
                </Show>
                <Show
                  when={
                    props.report?.other && props.report.other.groups > 0
                      ? props.report.other
                      : undefined
                  }
                  keyed
                >
                  {(other) => (
                    <TableRow>
                      <TableHead scope="row" class="wrap-anywhere whitespace-normal">
                        {formatCount(other.groups)} other{" "}
                        {plural(other.groups, words.one, words.many)}
                      </TableHead>
                      <FigureCells figures={other} />
                    </TableRow>
                  )}
                </Show>
              </TableBody>
            </Ledger>
          );
        }}
      </Show>
      <Ledger
        id="usage-days"
        heading="By day"
        column="Day"
        footer={`${formatCount(dayCount())} ${plural(dayCount(), "day", "days")}`}
        total={props.report}
      >
        <For each={years()} keyed={([year]) => year}>
          {(group) => (
            <TableBody>
              <Show when={props.showYears}>
                <TableRow class="bg-muted/50">
                  <TableHead scope="rowgroup" colspan={5}>
                    {group()[0]}
                  </TableHead>
                </TableRow>
              </Show>
              <For each={group()[1]} keyed={(day) => day.date}>
                {(day) => {
                  const date = () => new Date(day().date);
                  const soFar = () => day().date === props.report?.today;
                  return (
                    <TableRow
                      class={date().getUTCDay() === 0 ? "border-muted-foreground" : undefined}
                    >
                      <TableHead scope="row" class="wrap-anywhere whitespace-normal">
                        <time
                          datetime={day().date}
                          class="whitespace-normal [overflow-wrap:normal]"
                        >
                          <span class="text-muted-foreground">{UTC_WEEKDAY.format(date())}</span>{" "}
                          <span class="@sm:whitespace-nowrap">{UTC_DAY.format(date())}</span>
                        </time>
                        <Show when={soFar()}>
                          {" "}
                          <span class="unit">so far</span>
                        </Show>
                      </TableHead>
                      <FigureCells figures={day()} largest={largestDay()} />
                    </TableRow>
                  );
                }}
              </For>
            </TableBody>
          )}
        </For>
      </Ledger>
    </div>
  );
}
