import { useQuery } from "@tanstack/solid-query";
import {
  Link,
  Outlet,
  createFileRoute,
  useChildMatches,
  useLocation,
} from "@tanstack/solid-router";
import { FieldControl } from "@ui-sdk/solid/field";
import { BATCH_ID_PATTERN, jobIdSchema, jobStatusSchema, type Runner } from "contract";
import { For, createMemo, createSignal, deep, latest } from "solid-js";
import * as z from "zod/mini";

import { buttonVariants } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { NativeSelect } from "~/components/ui/native-select";

import { Field } from "../../../components/Field.tsx";
import { STATUS_WORDS } from "../../../components/JobStatus.tsx";
import { ListFilters, StatusFilters, statusFilter } from "../../../components/ListFilters.tsx";
import { memberPageHead } from "../../../page-title.ts";
import { orpc } from "../../../query.ts";
import { optionalText } from "../../../search-form.ts";
import { shortIds } from "../../../short-ids.ts";

/**
 * The list's filters and its page, held in the address so that a link or a reload keeps them. A
 * value the list cannot take is dropped, and the filters' form then shows what is applied; one the
 * hub refuses, such as a Batch ID it does not allow, is the hub's to name when the list is read.
 */
export const jobsSearchSchema = z.object({
  status: statusFilter(jobStatusSchema),
  statusUnknown: z.catch(
    z.optional(
      z.union([
        z.boolean(),
        z.stringbool({ truthy: ["true"], falsy: ["false"], case: "sensitive" }),
      ]),
    ),
    undefined,
  ),
  batchId: optionalText,
  runnerId: optionalText,
  after: z.catch(z.optional(jobIdSchema), undefined),
});
const jobsFiltersSchema = z.omit(jobsSearchSchema, { after: true });
export type JobsSearch = z.infer<typeof jobsSearchSchema>;

/** How many of the filters `search` applies; the page it reads from is not one. */
export function filterCount(search: JobsSearch) {
  return [
    search.status?.length,
    search.statusUnknown !== undefined,
    search.batchId,
    search.runnerId,
  ].filter(Boolean).length;
}

export const Route = createFileRoute("/_signed-in/_member/jobs")({
  head: ({ match }) => memberPageHead(match.context, "Jobs"),
  validateSearch: jobsSearchSchema,
  component: Jobs,
});

function Jobs() {
  // The form follows the filters as navigation begins. Paging changes only the list.
  const filters = useLocation({ select: (location) => jobsFiltersSchema.parse(location.search) });
  const listFailed = useChildMatches({
    select: (matches) => matches.some((match) => match.status === "error"),
  });
  const runners = useQuery(() => orpc.runners.list.queryOptions());
  // `deep` takes a store, which the Runners are not before their first answer. Thrown here, the
  // error would leave the route's error boundary set to rebuild this layout at each navigation.
  const roster = createMemo(() =>
    runners.dataUpdatedAt ? latest(() => deep(runners.data)) : undefined,
  );
  return (
    <>
      <div hidden={listFailed()}>
        <div class="head">
          <h1>Jobs</h1>
          <div class="controls">
            <Link class={buttonVariants({ variant: "default" })} to="/jobs/new">
              Submit a job
            </Link>
          </div>
        </div>
        <Filters filters={filters()} runners={roster() ?? []} />
      </div>
      <Outlet />
    </>
  );
}

const STATUS_UNKNOWN_WORDS = { true: "Only status unknown", false: "Only status known" };

/** The filters, as one form that applies them all at once. */
function Filters(props: { filters: z.infer<typeof jobsFiltersSchema>; runners: Runner[] }) {
  const [draftRunner, setDraftRunner] = createSignal<string>();
  const runnerNames = createMemo(() => {
    const ids = shortIds(props.runners.map(({ id }) => id));
    return new Map<string, string>(
      props.runners.map(({ id, name }) => [
        id,
        props.runners.some((other) => other.id !== id && other.name === name)
          ? `${name} (${ids.get(id)})`
          : name,
      ]),
    );
  });
  // Keep a chosen Runner identifiable when the roster changes, even before Apply.
  const runnerOptions = createMemo(() => {
    const options = [...runnerNames()].map(([id, label]) => ({ id, label }));
    for (const id of [props.filters.runnerId, draftRunner()]) {
      if (id && !options.some((option) => option.id === id))
        options.push({ id, label: `Runner ID: ${id}` });
    }
    return options;
  });
  const applied = () => {
    const { status, statusUnknown, batchId, runnerId } = props.filters;
    const words: string[] = [];
    if (status) words.push(`Status: ${status.map((one) => STATUS_WORDS[one]).join(", ")}`);
    if (statusUnknown !== undefined) words.push(STATUS_UNKNOWN_WORDS[`${statusUnknown}`]);
    if (batchId) words.push(`Batch: ${batchId}`);
    if (runnerId) {
      const name = runnerNames().get(runnerId);
      words.push(name === undefined ? `Runner ID: ${runnerId}` : `Runner: ${name}`);
    }
    return words;
  };

  return (
    <ListFilters
      to="/jobs"
      title="Filter the jobs"
      schema={jobsSearchSchema}
      filters={props.filters}
      queryKey={(input) => orpc.jobs.list.queryKey({ input })}
      applied={applied()}
      onReset={() => setDraftRunner(undefined)}
    >
      <StatusFilters
        statuses={jobStatusSchema.options}
        words={STATUS_WORDS}
        selected={props.filters.status}
      />
      <Field label="Status unknown">
        <FieldControl render={(part) => <NativeSelect {...part} />} name="statusUnknown">
          <option value="" defaultSelected={props.filters.statusUnknown === undefined}>
            Any
          </option>
          <option value="true" defaultSelected={props.filters.statusUnknown === true}>
            {STATUS_UNKNOWN_WORDS.true}
          </option>
          <option value="false" defaultSelected={props.filters.statusUnknown === false}>
            {STATUS_UNKNOWN_WORDS.false}
          </option>
        </FieldControl>
      </Field>
      <Field label="Batch">
        <Input
          name="batchId"
          pattern={BATCH_ID_PATTERN.source}
          title="Use letters, digits, underscores or hyphens. Start with a letter, digit or underscore."
          defaultValue={props.filters.batchId ?? ""}
        />
      </Field>
      <Field label="Runner">
        <FieldControl
          render={(part) => <NativeSelect {...part} />}
          name="runnerId"
          onChange={(event) => setDraftRunner(event.currentTarget.value)}
        >
          <option value="" defaultSelected={props.filters.runnerId === undefined}>
            Any
          </option>
          <For each={runnerOptions()} keyed={(option) => option.id}>
            {(option) => (
              <option value={option().id} defaultSelected={props.filters.runnerId === option().id}>
                {option().label}
              </option>
            )}
          </For>
        </FieldControl>
      </Field>
    </ListFilters>
  );
}
