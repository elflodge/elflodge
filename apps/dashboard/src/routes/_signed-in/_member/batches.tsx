import {
  Link,
  Outlet,
  createFileRoute,
  useChildMatches,
  useLocation,
} from "@tanstack/solid-router";
import { batchStatusSchema, LABEL_KEY_PATTERN, MAX_LABEL_NAME_LENGTH } from "contract";
import { createSignal } from "solid-js";
import * as z from "zod/mini";

import { buttonVariants } from "~/components/ui/button";
import { Input } from "~/components/ui/input";

import { BATCH_STATUS_WORDS } from "../../../batch.ts";
import { Field } from "../../../components/Field.tsx";
import { ListFilters, StatusFilters, statusFilter } from "../../../components/ListFilters.tsx";
import { memberPageHead } from "../../../page-title.ts";
import { orpc } from "../../../query.ts";
import { optionalText } from "../../../search-form.ts";

export const batchesSearchSchema = z.pipe(
  z.object({
    status: statusFilter(batchStatusSchema),
    labelKey: optionalText,
    labelValue: z.catch(z.optional(z.string()), undefined),
    after: optionalText,
  }),
  z.transform(({ labelKey, labelValue, ...statusAndCursor }) =>
    labelKey && labelValue !== undefined
      ? { ...statusAndCursor, labelKey, labelValue }
      : { ...statusAndCursor, labelKey: undefined, labelValue: undefined },
  ),
);
export type BatchesSearch = z.infer<typeof batchesSearchSchema>;

export function listInput(search: BatchesSearch) {
  return {
    status: search.status,
    after: search.after,
    labels: search.labelKey ? { [search.labelKey]: search.labelValue } : undefined,
  };
}

export function filterCount(search: BatchesSearch) {
  return Number(!!search.status?.length) + Number(!!search.labelKey);
}

export const Route = createFileRoute("/_signed-in/_member/batches")({
  head: ({ match }) => memberPageHead(match.context, "Batches"),
  validateSearch: batchesSearchSchema,
  component: Batches,
});

function Batches() {
  const appliedFilters = useLocation({
    select: ({ search }) => {
      const { after: _after, ...filters } = batchesSearchSchema.parse(search);
      return filters;
    },
  });
  const appliedWords = () => {
    const { status, labelKey, labelValue } = appliedFilters();
    const words: string[] = [];
    if (status) words.push(`Status: ${status.map((one) => BATCH_STATUS_WORDS[one]).join(", ")}`);
    if (labelKey) words.push(`Label: ${labelKey}=${JSON.stringify(labelValue)}`);
    return words;
  };
  const [draftValue, setDraftValue] = createSignal<string>();
  const failed = useChildMatches({
    select: (matches) => matches.some((match) => match.status === "error"),
  });

  return (
    <>
      <div hidden={failed()}>
        <div class="head">
          <h1>Batches</h1>
          <div class="controls">
            <Link class={buttonVariants({ variant: "default" })} to="/batches/-/new">
              Submit a Batch
            </Link>
          </div>
        </div>
        <ListFilters
          to="/batches"
          title="Filter the Batches"
          schema={batchesSearchSchema}
          filters={appliedFilters()}
          queryKey={(filters) => orpc.batches.list.queryKey({ input: listInput(filters) })}
          onReset={() => setDraftValue(undefined)}
          applied={appliedWords()}
        >
          <StatusFilters
            words={BATCH_STATUS_WORDS}
            statuses={batchStatusSchema.options}
            selected={appliedFilters().status}
          />
          <Field label="Label key">
            <Input
              name="labelKey"
              pattern={LABEL_KEY_PATTERN.source}
              title={`Use a name of up to ${MAX_LABEL_NAME_LENGTH} letters, digits, hyphens, underscores or dots. Start and end with a letter or digit. An optional DNS prefix ends in a slash.`}
              defaultValue={appliedFilters().labelKey ?? ""}
              required={!!(draftValue() ?? appliedFilters().labelValue)}
            />
          </Field>
          <Field label="Label value">
            <Input
              name="labelValue"
              defaultValue={appliedFilters().labelValue ?? ""}
              onInput={({ currentTarget }) => setDraftValue(currentTarget.value)}
            />
          </Field>
        </ListFilters>
      </div>
      <Outlet />
    </>
  );
}
