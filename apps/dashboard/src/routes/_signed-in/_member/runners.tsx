import { Circle, CircleQuestionMark } from "@lucide/solid";
import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query";
import { createFileRoute } from "@tanstack/solid-router";
import {
  AlertDialogTrigger,
  createAlertDialogController,
  type AlertDialogController,
} from "@ui-sdk/solid/alert-dialog";
import { type Runner, type RunnerCapabilities, problemOf } from "contract";
import { For, Show, createMemo, createSignal, deep, flush, latest } from "solid-js";

import { PageHeader } from "~/components/PageHeader.tsx";
import { buttonVariants } from "~/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Empty } from "~/components/ui/empty";
import { Item, ItemActions, ItemContent, ItemGroup } from "~/components/ui/item";

import { api, hubFailureDetail, readFromHub } from "../../../api-client.ts";
import { AddRunner } from "../../../components/AddRunner.tsx";
import { ConfirmDialog } from "../../../components/ConfirmDialog.tsx";
import { FailedReadNotice, ReadErrorPage } from "../../../components/FailedReadNotice.tsx";
import { Instant, LastContact } from "../../../components/Instant.tsx";
import { LoadingRunners } from "../../../components/LoadingRunners.tsx";
import { Notice } from "../../../components/Notice.tsx";
import { formatCount, plural, timeZoneNote } from "../../../format.ts";
import { memberPageHead } from "../../../page-title.ts";
import { PAGE_LOAD, REFRESH_INTERVAL_MS, orpc, writeAbsence } from "../../../query.ts";
import { shortIds } from "../../../short-ids.ts";

/** A Runner to remove, named as the member saw it when they pressed Remove. */
type Removal = { id: string; name: string; sid: string };

const CONNECTION_NOTE =
  "Connected means the hub has heard from the Runner in about the last two minutes.";

export const Route = createFileRoute("/_signed-in/_member/runners")({
  head: ({ match }) => memberPageHead(match.context, "Runners"),
  loader: async ({ context }) => {
    if (!context.member) return;
    await readFromHub("The Runners", () =>
      context.queryClient.query(orpc.runners.list.queryOptions(PAGE_LOAD)),
    );
  },
  pendingComponent: LoadingRunners,
  errorComponent: (props) => <ReadErrorPage {...props} heading="Runners" note={CONNECTION_NOTE} />,
  component: Runners,
});

function Runners() {
  const context = Route.useRouteContext();
  const queryClient = useQueryClient();
  const runners = useQuery(() =>
    orpc.runners.list.queryOptions({ refetchInterval: REFRESH_INTERVAL_MS }),
  );
  // While a read of the list is in flight, `runners.data` is pending, and Solid can hold the
  // confirmation's writes with a render pass here that reads it until the read lands: read directly
  // by the rows, its opening waited; by the rest of the page alone, its "Working…" did.
  const list = createMemo(() => latest(() => deep(runners.data)));
  // Each removal mounts a fresh status, even when its message repeats.
  const [removed, setRemoved] = createSignal<{ message: string }>();
  const ids = createMemo(() => shortIds(list().map((runner) => runner.id)));
  const shortId = (runner: Runner) => ids().get(runner.id) ?? runner.id;

  const removing = useMutation(() => orpc.runners.delete.mutationOptions());
  const confirmRemove = createAlertDialogController<Removal>();
  let notice: HTMLElement | undefined;

  async function remove(runner: Removal) {
    const label = `${runner.name} ${runner.sid}`;
    const queryKey = orpc.runners.list.queryKey();
    const reread = () => queryClient.invalidateQueries({ queryKey, exact: true });
    let removal;
    try {
      removal = await removing.mutate({ id: runner.id });
    } catch (error) {
      if (problemOf(error)?.status !== 404) {
        // Even a refused removal can mean the Runner is gone since the list was read.
        void reread();
        throw error;
      }
      // One read decides whether it is already gone, while the dialog waits: tried once, within the
      // hub deadline, offline too. Not through Query: `queryClient.query` with its own retry and
      // networkMode leaves those options on the query, and an invalidation, which fetches with the
      // query's options, would then try the list once and without waiting for the network, until the
      // page's own observer reads it again.
      const current = await api.runners.list().catch(() => undefined);
      // A read that fails, or outlasts the hub deadline, decides nothing: the refusal stands.
      if (!current) {
        void reread();
        throw error;
      }
      if (current.some((item) => item.id === runner.id)) throw error;
      await writeAbsence(queryClient, queryKey, (cached) =>
        cached.filter((item) => item.id !== runner.id),
      );
      setRemoved({ message: `${label} is already gone.` });
      // On the page before the dialog closes and focus moves to it.
      flush();
      return;
    }
    setRemoved({
      message: removalSummary(label, removal.endedJobs.length, removal.jobsWithFilesLeft.length),
    });
    // Render the outcome before starting a background read that may need to retry. The reads start
    // before UI SDK closes the dialog, which is no matter: nothing the dialog, the notice or a row
    // reads waits for them.
    flush();
    void reread();
    // Jobs ended by the removal are stale wherever they are shown.
    void queryClient.invalidateQueries({ queryKey: orpc.jobs.key() });
  }

  return (
    <>
      <PageHeader title="Runners">
        <AddRunner
          organizationName={context().member?.organization.name}
          managesKeys={context().managesKeys}
          runners={list()}
          readFailed={runners.isError}
          shortId={shortId}
        />
      </PageHeader>
      {/* Keep the note before notices and mounted so it stays inert if a Runner arrives. */}
      <div hidden={!runners.isError && list().length === 0}>
        <p class="note">
          {timeZoneNote()} {CONNECTION_NOTE}
        </p>
      </div>
      <Show when={removed()} keyed>
        {(removal) => (
          <Notice
            role="status"
            focusRef={(element) => {
              notice = element;
            }}
          >
            {removal.message}
          </Notice>
        )}
      </Show>
      {/* A read after the first that failed: what is shown is from an earlier one. */}
      <Show when={runners.isError}>
        <FailedReadNotice
          what="The Runners"
          detail={hubFailureDetail(runners.error)}
          failedAt={runners.errorUpdatedAt}
          readAt={runners.dataUpdatedAt}
        />
      </Show>
      {/* A Runner can register while Add Runner is open, the list then replacing "No Runners
          yet", with a notice showing or not. Both list states sit in one container, which the
          open dialog has made inert, so the new Runner's Remove stays behind the dialog. */}
      <div>
        <Show
          when={list().length}
          fallback={
            <Empty>
              <h2>No Runners yet</h2>
              <p>
                A Runner runs jobs. Add one with the command Add Runner gives, and it is listed here
                once it registers.
              </p>
            </Empty>
          }
        >
          <RunnerList
            runners={list()}
            managesKeys={context().managesKeys}
            confirmRemove={confirmRemove}
            readAt={runners.dataUpdatedAt}
            shortId={shortId}
          />
        </Show>
      </div>
      <ConfirmDialog
        controller={confirmRemove}
        heading={(runner) => (
          <>
            Remove <span class="font-mono">{runner.name}</span>{" "}
            <span class="sid">{runner.sid}</span>?
          </>
        )}
        confirm={(runner) => `Remove ${runner.name} ${runner.sid}`}
        act={remove}
        notice={() => notice}
      >
        {() => (
          <>
            <p>Its key stops working and its connection is dropped at once.</p>
            <p>
              <b>Every job it holds that has not ended, ends now</b>: failed as{" "}
              <code>runnerRemoved</code>, or cancelled where a cancel was waiting. None of them can
              be resumed, and they may still run on the host unseen.
            </p>
          </>
        )}
      </ConfirmDialog>
    </>
  );
}

/** What a removal did, for the notice that says it was done. */
function removalSummary(label: string, ended: number, filesLeft: number): string {
  const endedWords =
    ended === 0
      ? "It held no unfinished jobs."
      : `It ended ${formatCount(ended)} unfinished ${plural(ended, "job", "jobs")}.`;
  const filesWords =
    filesLeft === 0
      ? ""
      : ` Its host may still hold the files of ${formatCount(filesLeft)} ${plural(filesLeft, "job", "jobs")}.`;
  return `${label} is removed. ${endedWords}${filesWords}`;
}

function RunnerList(props: {
  runners: Runner[];
  readAt: number;
  shortId: (runner: Runner) => string;
  managesKeys: boolean;
  confirmRemove: AlertDialogController<Removal>;
}) {
  return (
    <ItemGroup>
      {/* Keyed by ID, so that a read again keeps each record. */}
      <For each={props.runners} keyed={(runner) => runner.id}>
        {(runner) => {
          const sid = () => props.shortId(runner());
          return (
            <Item role="listitem" variant="outline" id={runner().id}>
              <ItemContent>
                <h2>
                  <span class="font-mono">{runner().name}</span> <span class="sid">{sid()}</span>
                </h2>
                <Show
                  when={runner().connected}
                  fallback={
                    <>
                      <p class="flex items-center gap-1 font-medium text-unknown">
                        <Circle />
                        Not connected
                      </p>
                      <p class="note text-unknown">
                        <CircleQuestionMark />
                        <span>Its queued and running jobs show status unknown.</span>
                      </p>
                    </>
                  }
                >
                  <p class="flex items-center gap-1 font-medium text-success">
                    <Circle class="fill-current" />
                    Connected
                  </p>
                </Show>
                <OfferedProviders models={runner().availableModels} />
                <Collapsible>
                  <CollapsibleTrigger class={buttonVariants({ variant: "link", class: "px-0" })}>
                    Runner details
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <dl>
                      <dt>Last contact</dt>
                      <dd>
                        <LastContact at={runner().lastSeenAt} readAt={props.readAt} />
                      </dd>
                      <dt>Registered</dt>
                      <dd>
                        <Instant value={runner().registeredAt} />
                      </dd>
                    </dl>
                    <Capabilities capabilities={runner().capabilities} />
                  </CollapsibleContent>
                </Collapsible>
              </ItemContent>
              <Show when={props.managesKeys}>
                <ItemActions class="max-sm:w-full sm:self-start">
                  <AlertDialogTrigger
                    controller={props.confirmRemove}
                    payload={{ id: runner().id, name: runner().name, sid: sid() }}
                    class={buttonVariants({ variant: "destructive" })}
                    aria-label={`Remove ${runner().name} ${sid()}`}
                  >
                    Remove
                  </AlertDialogTrigger>
                </ItemActions>
              </Show>
            </Item>
          );
        }}
      </For>
    </ItemGroup>
  );
}

/** What a Runner reported its jobs can do, as the hub gives it. */
function Capabilities(props: { capabilities: RunnerCapabilities | null }) {
  return (
    <Show
      when={props.capabilities}
      fallback={<p class="note">It has reported nothing this hub can read.</p>}
      keyed
    >
      {(capabilities) => (
        <dl>
          <dt>Version</dt>
          <dd class="font-mono">{capabilities.runnerVersion}</dd>
          <dt>Extensions</dt>
          <dd>
            <Show when={capabilities.extensions.length > 0} fallback="None">
              <ul>
                <For each={capabilities.extensions}>
                  {(extension) => (
                    <li class="font-mono">
                      {extension.name}
                      {extension.version === undefined ? "" : ` ${extension.version}`}
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </dd>
          <dt>Web search</dt>
          <dd>{webSearchWords(capabilities.webSearch)}</dd>
        </dl>
      )}
    </Show>
  );
}

/** The providers whose models a Runner offers: the models themselves are in a form's list. */
function OfferedProviders(props: { models: Runner["availableModels"] }) {
  const providers = () =>
    Object.entries(props.models)
      .filter(([, modelIds]) => modelIds.length > 0)
      .map(([provider]) => provider);
  return (
    <Show when={providers().length > 0} fallback={<p class="text-unknown">No models</p>}>
      <p>
        Models from{" "}
        <For each={providers()}>
          {(provider, index) => (
            <>
              {index() > 0 ? ", " : ""}
              <code>{provider}</code>
            </>
          )}
        </For>
      </p>
    </Show>
  );
}

/** Which jobs may search the web, as the Runner reported it. */
function webSearchWords(webSearch: RunnerCapabilities["webSearch"]) {
  if (webSearch === undefined) return "Not reported";
  if (!webSearch.enabled) return "Off";
  // Pi's name for a ChatGPT subscription, the one sign-in whose jobs search without a provider the
  // operator named.
  if (webSearch.onlyForModelsOf === "openai-codex") return "Only for jobs on a ChatGPT sign-in";
  if (webSearch.onlyForModelsOf !== undefined)
    return (
      <>
        Only for jobs on a model of <code>{webSearch.onlyForModelsOf}</code>
      </>
    );
  if (webSearch.allowedProviders === undefined) return "For every job";
  return (
    <>
      For every job, through{" "}
      <For each={webSearch.allowedProviders}>
        {(provider, index) => (
          <>
            {index() > 0 ? " or " : ""}
            <code>{provider}</code>
          </>
        )}
      </For>
    </>
  );
}
