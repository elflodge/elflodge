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
import {
  ListFilterPanel,
  ListFilters,
  StatusFilters,
  statusFilter,
} from "../../../components/ListFilters.tsx";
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
    <ListFilterPanel>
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
    </ListFilterPanel>
  );
}

/** The filters, as one form that applies them all at once. */
function Filters(props: { filters: z.infer<typeof jobsFiltersSchema>; runners: Runner[] }) {
  const [draftRunner, setDraftRunner] = createSignal<string>();
  // Keep a chosen Runner identifiable when the roster changes, even before Apply.
  const runnerOptions = createMemo(() => {
    const ids = shortIds(props.runners.map(({ id }) => id));
    const options = props.runners.map(({ id, name }) => ({
      id,
      label: props.runners.some((other) => other.id !== id && other.name === name)
        ? `${name} (${ids.get(id)})`
        : name,
    }));
    for (const id of [props.filters.runnerId, draftRunner()]) {
      if (id && !options.some((option) => option.id === id))
        options.push({ id, label: `Runner ID: ${id}` });
    }
    return options;
  });

  return (
    <ListFilters
      to="/jobs"
      schema={jobsSearchSchema}
      filters={props.filters}
      queryKey={(input) => orpc.jobs.list.queryKey({ input })}
      label="Filter the jobs"
      applied={filterCount(props.filters)}
      onReset={() => setDraftRunner(undefined)}
      firstRow={
        <>
          <StatusFilters
            statuses={jobStatusSchema.options}
            words={STATUS_WORDS}
            selected={props.filters.status}
          />
          <Field class="filter-field" label="Status unknown">
            <FieldControl render={(part) => <NativeSelect {...part} />} name="statusUnknown">
              <option value="" defaultSelected={props.filters.statusUnknown === undefined}>
                Any
              </option>
              <option value="true" defaultSelected={props.filters.statusUnknown === true}>
                Only status unknown
              </option>
              <option value="false" defaultSelected={props.filters.statusUnknown === false}>
                Only status known
              </option>
            </FieldControl>
          </Field>
        </>
      }
    >
      <Field class="filter-field" label="Batch">
        <Input
          name="batchId"
          pattern={BATCH_ID_PATTERN.source}
          title="Use letters, digits, underscores or hyphens. Start with a letter, digit or underscore."
          defaultValue={props.filters.batchId ?? ""}
        />
      </Field>
      <Field class="filter-field" label="Runner">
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
