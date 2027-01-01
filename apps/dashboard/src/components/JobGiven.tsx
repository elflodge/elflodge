import type { JSX } from "@solidjs/web";
import { skipToken, useQuery } from "@tanstack/solid-query";
import type { Job, JobInputs } from "contract";
import {
  For,
  Match,
  Show,
  Switch,
  createMemo,
  createSignal,
  flush,
  onSettled,
  untrack,
} from "solid-js";

import { Button } from "~/components/ui/button";
import { CodeBlock, CodeBlockContent } from "~/components/ui/code-block";
import { Skeleton } from "~/components/ui/skeleton";
import { cn } from "~/lib/utils";

import { api, failureDetailSuffix, hubFailureDetail } from "../api-client.ts";
import { focusIfLost } from "../form.ts";
import { formatBytes } from "../format-bytes.ts";
import { formatCount } from "../format.ts";
import { orpc } from "../query.ts";
import { jobFileAddress } from "./JobRecord.tsx";
import { Notice } from "./Notice.tsx";
import { WrittenText } from "./TextPreview.tsx";

type InputFile = JobInputs["files"][number];

/**
 * What a job was given: its input and Input files, and its Batch's instructions. `children` is what
 * it answered, once it has an Output (`besideOutput`), for a reader to check against them.
 *
 * Once the hub has deleted the job's details, the instructions alone are left, as they are the
 * Batch's, and take the input's place beside the Output.
 *
 * It keeps its elements when the Output arrives, so a file the reader opened and a text they unfolded
 * stay open, and the browser can keep their place.
 */
export function JobGiven(props: { job: Job; besideOutput: boolean; children: JSX.Element }) {
  // What the job was given never changes, so each part is read once and not again.
  const inputsRead = useQuery(() =>
    orpc.jobs.inputs.queryOptions({
      input: props.job.detailsDeletedAt ? skipToken : { id: props.job.id },
      staleTime: "static",
    }),
  );
  const agentRead = useQuery(() => {
    const id = props.job.batchId;
    return orpc.batches.agent.queryOptions({
      input: id ? { id } : skipToken,
      staleTime: "static",
    });
  });
  // Read only once answered, as `data` would suspend the page before; nothing reads them again, so
  // the answers need no keeping through a later read.
  const inputs = createMemo(() => (inputsRead.dataUpdatedAt ? inputsRead.data : undefined));
  const agent = createMemo(() => (agentRead.dataUpdatedAt ? agentRead.data : undefined));
  // Beside the Output it is checked against, more of each text shows. It keeps the length it opened
  // with, so none changes under a reader when the job ends.
  const lines = untrack(() => (props.besideOutput ? 20 : 6));
  let givenPart: HTMLElement | undefined;
  let toldPart: HTMLElement | undefined;
  return (
    <div
      class={cn(
        // No box of its own where its parts stack: when all of it was in view, the browser would keep
        // that box in place, and the Output arriving at its top would move the part being read.
        "contents min-w-0 gap-4 lg:grid",
        // The instructions' row takes the height a shown file adds, so nothing parts them from the
        // Output.
        props.besideOutput &&
          "lg:col-span-full lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:grid-rows-[auto_1fr] lg:gap-x-8",
      )}
    >
      {props.children}
      <Show when={!props.job.detailsDeletedAt}>
        <div
          ref={(element) => {
            givenPart = element;
          }}
          tabindex={-1}
          class={cn(
            // A column before the Output arrives too: an element whose kind of box changes is built anew
            // by the browser, which then holds no reader's place in it.
            "record-sections flex flex-col",
            // The height of the Output and the instructions, so a file shown here stays in view while
            // they are read.
            props.besideOutput && "lg:col-start-2 lg:row-[1/span_2]",
          )}
        >
          <Show
            when={inputs()}
            keyed
            fallback={
              <GivenUnread
                part="input"
                read={inputsRead}
                onRetry={async () => {
                  await inputsRead.refetch();
                  focusIfLost(givenPart);
                }}
              />
            }
          >
            {(given) => (
              <>
                <Show when={given.input} keyed>
                  {(text) => <JobInput text={text} lines={lines} />}
                </Show>
                <Show when={given.files.length > 0}>
                  <JobInputFiles
                    jobId={props.job.id}
                    files={given.files}
                    besideOutput={props.besideOutput}
                  />
                </Show>
              </>
            )}
          </Show>
        </div>
      </Show>
      <Show when={props.job.batchId}>
        <div
          ref={(element) => {
            toldPart = element;
          }}
          tabindex={-1}
          class={cn(
            "record-sections content-start",
            props.besideOutput &&
              (props.job.detailsDeletedAt
                ? "lg:col-start-2 lg:row-start-1"
                : "lg:col-start-1 lg:row-start-2"),
          )}
        >
          <Show
            when={agent()}
            keyed
            fallback={
              <GivenUnread
                part="instructions"
                read={agentRead}
                onRetry={async () => {
                  await agentRead.refetch();
                  focusIfLost(toldPart);
                }}
              />
            }
          >
            {(told) => (
              <JobInstructions
                instructions={told.instructions}
                outputSchema={told.outputContract.schema}
                lines={lines}
              />
            )}
          </Show>
        </div>
      </Show>
    </div>
  );
}

/** What the job's agent was told: its Batch's instructions, and the schema its Output must match. */
function JobInstructions(props: {
  instructions: string | undefined;
  outputSchema: unknown;
  lines: 6 | 20;
}) {
  const schema = createMemo(() => JSON.stringify(props.outputSchema, null, 2));
  return (
    <section class="record-section" aria-labelledby="job-instructions">
      <h2 id="job-instructions">Instructions</h2>
      <Show when={props.instructions} keyed fallback={<p class="note">None</p>}>
        {(text) => <WrittenText id="job-instructions-text" text={text} lines={props.lines} />}
      </Show>
      <details class="mt-2">
        <summary class="cursor-pointer py-2 font-medium touch:py-3">Show the Output schema</summary>
        <CodeBlock>
          <CodeBlockContent aria-label="Output schema">{schema()}</CodeBlockContent>
        </CodeBlock>
      </details>
    </section>
  );
}

/** The job's own input text. */
function JobInput(props: { text: string; lines: 6 | 20 }) {
  return (
    <section class="record-section" aria-labelledby="job-input">
      <h2 id="job-input">Input</h2>
      <WrittenText id="job-input-text" text={props.text} lines={props.lines} />
    </section>
  );
}

/** In place of what could not be read, with a way to ask for it again. */
function Unread(props: {
  what: string;
  detail?: string;
  /** Asks again: the button keeps the focus until it settles. */
  onRetry: () => unknown;
  /** Asked again, with no answer yet. */
  retrying?: boolean;
}) {
  return (
    <div class="mt-2 grid justify-items-start gap-3">
      <Show when={!props.retrying}>
        <Notice role="alert">
          {props.what} could not be read{failureDetailSuffix(props.detail ?? "")}
        </Notice>
      </Show>
      <Button variant="outline" onClick={() => props.onRetry()}>
        Try again
      </Button>
    </div>
  );
}

/**
 * In place of the job's input and Input files, or of its instructions, until the hub has given
 * them.
 */
function GivenUnread(props: {
  part: "input" | "instructions";
  read: { isError: boolean; error: unknown; errorUpdateCount: number };
  onRetry: () => Promise<unknown>;
}) {
  return (
    <section class="record-section" aria-labelledby={`job-${props.part}`}>
      <h2 id={`job-${props.part}`}>{props.part === "input" ? "Input" : "Instructions"}</h2>
      <Show
        // Kept through a retry, which clears the error, so the button keeps the focus.
        when={props.read.errorUpdateCount > 0}
        fallback={
          <>
            <Skeleton class="h-24" />
            <p class="sr-only" role="status">
              Loading the {props.part}
            </p>
          </>
        }
      >
        <Unread
          what={`The ${props.part}`}
          detail={props.read.isError ? hubFailureDetail(props.read.error) : undefined}
          retrying={!props.read.isError}
          onRetry={() => props.onRetry()}
        />
      </Show>
    </section>
  );
}

/** How many files the list shows before it is asked for the rest. */
const FILES_SHOWN = 6;
/** The largest file the page shows without being asked. */
const SHOWN_UNASKED_BYTES = 20 * 1024 * 1024;
/** The largest text file the page shows: a longer one opens by its name. */
const TEXT_SHOWN_BYTES = 1024 * 1024;

type FileKind = "pdf" | "image" | "text";

/** How the page shows a file of the type the hub serves it as, if it names one. */
function kindOf(file: InputFile): FileKind | undefined {
  if (file.inlineMediaType === "application/pdf") return "pdf";
  if (file.inlineMediaType?.startsWith("image/")) return "image";
  if (file.inlineMediaType?.startsWith("text/") && file.sizeBytes <= TEXT_SHOWN_BYTES)
    return "text";
  return undefined;
}

/**
 * The job's Input files: each one's name opens or downloads it, as the hub serves its type, and a
 * PDF, an image or a text file can be shown in the page, one at a time. Beside an Output to check
 * against them (`besideOutput`), the first such file of a short list is shown without a press, and
 * stays in view while the Output is read.
 */
function JobInputFiles(props: {
  jobId: string;
  files: readonly InputFile[];
  besideOutput: boolean;
}) {
  const short = () => props.files.length <= FILES_SHOWN + 1;
  const [all, setAll] = createSignal(false);
  const listed = () => (all() || short() ? props.files : props.files.slice(0, FILES_SHOWN));
  // Undefined until the reader chooses, and null once they hide the file.
  const [chosen, setChosen] = createSignal<InputFile | null>();
  // The files never change, and a thousand of them need not each be tracked.
  const first = untrack(() => props.files.find(kindOf));
  const unasked = () =>
    props.besideOutput && short() && first && first.sizeBytes <= SHOWN_UNASKED_BYTES ? first : null;
  const shown = () => {
    const file = chosen();
    return file === undefined ? unasked() : file;
  };
  return (
    <section class="record-section flex flex-1 flex-col" aria-labelledby="job-input-files">
      <h2 id="job-input-files">
        Input files
        <Show when={props.files.length > 1}>
          {" "}
          <span class="unit">{formatCount(props.files.length)}</span>
        </Show>
      </h2>
      {/* A long list scrolls in its place, so a file shown under it stays near its row. */}
      <ul class="grid max-h-96 auto-rows-max grid-cols-[minmax(0,1fr)_auto_auto] gap-x-4 overflow-y-auto">
        <For each={listed()} keyed={(file) => file.path}>
          {(file) => {
            const isShown = () => shown()?.path === file().path;
            return (
              <li class="col-span-full grid min-h-9 grid-cols-subgrid items-center py-0.5">
                <a
                  class="stands-alone font-mono wrap-anywhere"
                  href={jobFileAddress(props.jobId, "inputs", file().path)}
                  download={file().inlineMediaType === undefined}
                >
                  {file().path}
                </a>
                <span class="whitespace-nowrap">{formatBytes(file().sizeBytes)}</span>
                <Show when={kindOf(file())}>
                  <Button
                    variant="outline"
                    class="col-start-3"
                    aria-expanded={isShown() ? "true" : "false"}
                    aria-controls="job-input-file-view"
                    aria-label={`${isShown() ? "Hide" : "Show"} ${file().path}`}
                    onClick={() => setChosen(isShown() ? null : file())}
                  >
                    {isShown() ? "Hide" : "Show"}
                  </Button>
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
      <Show when={!short()}>
        <p class="-ml-2.5">
          <Button
            variant="ghost"
            aria-expanded={all() ? "true" : "false"}
            onClick={() => {
              const shortening = all();
              setAll(!shortening);
              // A file is not shown without its row, which names it and hides it.
              if (
                shortening &&
                !props.files.slice(0, FILES_SHOWN).some((file) => file === chosen())
              )
                setChosen(null);
            }}
          >
            {all()
              ? "Show the first files only"
              : `Show all ${formatCount(props.files.length)} files`}
          </Button>
        </p>
      </Show>
      <div id="job-input-file-view" class="flex flex-1 flex-col">
        <Show when={shown()} keyed>
          {(file) => (
            <div
              class={cn(
                "mt-2 [--file-view-height:min(48rem,80svh)]",
                props.besideOutput &&
                  "lg:sticky lg:top-4 lg:[--file-view-height:min(56rem,calc(100svh-2rem))]",
              )}
            >
              <ShownFile jobId={props.jobId} file={file} />
            </div>
          )}
        </Show>
      </div>
    </section>
  );
}

/** A file, in a pane no taller than `--file-view-height`. */
function ShownFile(props: { jobId: string; file: InputFile }) {
  const [failed, setFailed] = createSignal<"unread" | "locked">();
  const address = () => jobFileAddress(props.jobId, "inputs", props.file.path);
  const label = () => `Input file ${props.file.path}`;
  let pane: HTMLDivElement | undefined;
  return (
    <div
      ref={(element) => {
        pane = element;
      }}
      tabindex={-1}
    >
      <Show
        when={!failed()}
        fallback={
          <Show
            when={failed() === "unread"}
            fallback={
              <Notice role="alert">
                {props.file.path} needs a password. Open it by its name to enter it.
              </Notice>
            }
          >
            <Unread
              what={props.file.path}
              onRetry={() => {
                setFailed(undefined);
                flush();
                focusIfLost(pane);
              }}
            />
          </Show>
        }
      >
        <Switch>
          <Match when={kindOf(props.file) === "pdf"}>
            <ShownPdf address={address()} label={label()} onError={setFailed} />
          </Match>
          <Match when={kindOf(props.file) === "image"}>
            <div class={`${FRAME} max-h-(--file-view-height) overflow-y-auto`}>
              {/* White behind it, as a drawing without a ground is mostly dark lines. */}
              <img
                class="mx-auto block h-auto max-w-full bg-white"
                src={address()}
                alt={label()}
                onError={() => setFailed("unread")}
              />
            </div>
          </Match>
          <Match when={kindOf(props.file) === "text"}>
            <ShownText
              jobId={props.jobId}
              path={props.file.path}
              onRead={() => focusIfLost(pane)}
            />
          </Match>
        </Switch>
      </Show>
    </div>
  );
}

const FRAME = "overflow-hidden rounded-lg border border-input bg-muted";

/** A PDF, its pages fitted to the pane's width and scrolling in it. */
function ShownPdf(props: {
  address: string;
  label: string;
  onError: (why: "unread" | "locked") => void;
}) {
  const [drawn, setDrawn] = createSignal(false);
  let container: HTMLDivElement | undefined;
  onSettled(() => {
    const left = new AbortController();
    const show = async (element: HTMLDivElement, address: string) => {
      try {
        // Loaded with the first PDF shown, as it is larger than the rest of the page.
        const { showPdf } = await import("../pdf.ts");
        if (left.signal.aborted) return;
        await showPdf(element, address, left.signal);
        setDrawn(true);
      } catch (error) {
        if (left.signal.aborted) return;
        console.error(error);
        // PDF.js's name for a PDF that asks for a password.
        const locked = error instanceof Error && error.name === "PasswordException";
        props.onError(locked ? "locked" : "unread");
      }
    };
    if (container) void show(container, props.address);
    return () => left.abort();
  });
  return (
    // As tall as an A4 page at this width: PDF.js lays its pages out in a box of a set height.
    <div
      class={cn(
        FRAME,
        "relative aspect-[1/1.414] max-h-(--file-view-height) w-full",
        // On the frame, which would clip a ring around what scrolls in it. Forced colours drop the
        // ring, and there it has the outline that Solid UI gives what has the focus.
        "has-[>:focus-visible]:border-ring has-[>:focus-visible]:ring-3 has-[>:focus-visible]:ring-ring/50 forced-colors:has-[>:focus-visible]:outline-2 forced-colors:has-[>:focus-visible]:outline-[Highlight]",
      )}
    >
      <div
        ref={(element) => {
          container = element;
        }}
        // It scrolls, so the keyboard must reach it.
        tabindex={0}
        role="region"
        aria-label={props.label}
        class="absolute inset-0 overflow-auto outline-none"
      >
        <div class="pdfViewer" />
      </div>
      <Show when={!drawn()}>
        <Loading what={props.label} />
      </Show>
    </div>
  );
}

function Loading(props: { what: string }) {
  return (
    <>
      <Skeleton class="absolute inset-0 rounded-none" />
      <p class="sr-only" role="status">
        Loading {props.what}
      </p>
    </>
  );
}

/** A text file, shown as a code block shows it. */
function ShownText(props: { jobId: string; path: string; onRead: () => void }) {
  const read = useQuery(() => {
    const input = { id: props.jobId, path: props.path };
    return {
      // The file's text is kept, not the answer it came in, so under the call's key, not as its
      // answer.
      queryKey: orpc.jobs.downloadInputFile.key({ input }),
      // The hub serves every text file as UTF-8.
      queryFn: async ({ signal }: { signal: AbortSignal }) =>
        new Response((await api.jobs.downloadInputFile(input, { signal })).body).text(),
      staleTime: "static" as const,
    };
  });
  return (
    <Switch
      fallback={
        <div class={`${FRAME} relative h-64`}>
          <Loading what={props.path} />
        </div>
      }
    >
      <Match when={read.dataUpdatedAt}>
        <CodeBlock class="max-h-(--file-view-height)">
          <CodeBlockContent wrap aria-label={`Input file ${props.path}`}>
            {read.data}
          </CodeBlockContent>
        </CodeBlock>
      </Match>
      <Match when={read.errorUpdateCount > 0}>
        <Unread
          what={props.path}
          detail={read.isError ? hubFailureDetail(read.error) : undefined}
          retrying={!read.isError}
          onRetry={async () => {
            await read.refetch();
            props.onRead();
          }}
        />
      </Match>
    </Switch>
  );
}
