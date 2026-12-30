import { useQuery } from "@tanstack/solid-query";
import type { JobInputs } from "contract";
import { For, Match, Show, Switch, createMemo, createSignal, onSettled, untrack } from "solid-js";

import { Button } from "~/components/ui/button";
import { CodeBlock, CodeBlockContent } from "~/components/ui/code-block";
import { Skeleton } from "~/components/ui/skeleton";

import { api, failureDetailSuffix, hubFailureDetail } from "../api-client.ts";
import { formatBytes } from "../format-bytes.ts";
import { formatCount } from "../format.ts";
import { orpc } from "../query.ts";
import { jobFileAddress } from "./JobRecord.tsx";
import { Notice } from "./Notice.tsx";
import { WrittenText } from "./TextPreview.tsx";

type InputFile = JobInputs["files"][number];

/** What the job's agent was told: its Batch's instructions, and the schema its Output must match. */
export function JobInstructions(props: {
  instructions: string | undefined;
  outputSchema: unknown;
}) {
  const schema = createMemo(() => JSON.stringify(props.outputSchema, null, 2));
  return (
    <section class="record-section" aria-labelledby="job-instructions">
      <h2 id="job-instructions">Instructions</h2>
      <Show when={props.instructions} keyed fallback={<p class="note">None</p>}>
        {(text) => <WrittenText id="job-instructions-text" text={text} />}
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
export function JobInput(props: { text: string }) {
  return (
    <section class="record-section" aria-labelledby="job-input">
      <h2 id="job-input">Input</h2>
      <WrittenText id="job-input-text" text={props.text} />
    </section>
  );
}

/** In place of a part that could not be read, with a way to ask for it again. */
function Unread(props: { what: string; detail?: string; onRetry: () => void }) {
  return (
    <div class="mt-2 grid justify-items-start gap-3">
      <Notice role="alert">
        {props.what} could not be read{failureDetailSuffix(props.detail ?? "")}
      </Notice>
      <Button variant="outline" onClick={() => props.onRetry()}>
        Try again
      </Button>
    </div>
  );
}

/**
 * In place of the job's input and Input files, or of its instructions, while the hub is asked for
 * them, and when it does not give them: `failure` is the read's failure then.
 */
export function GivenUnread(props: {
  part: "input" | "instructions";
  failure: unknown;
  onRetry: () => void;
}) {
  return (
    <section class="record-section" aria-labelledby={`job-${props.part}`}>
      <h2 id={`job-${props.part}`}>{props.part === "input" ? "Input" : "Instructions"}</h2>
      <Show
        when={props.failure}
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
          detail={hubFailureDetail(props.failure)}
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

/** Whether this browser shows a PDF inside a page, and the page is wide enough to read one in. */
function createShowsPdf() {
  const query = matchMedia("(width > 640px)");
  const [wide, setWide] = createSignal(query.matches);
  onSettled(() => {
    const changed = () => setWide(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  });
  return () => wide() && navigator.pdfViewerEnabled;
}

/**
 * The job's Input files: each one's name opens or downloads it, as the hub serves its type, and a
 * PDF, an image or a text file can be shown in the page, one at a time. `shownUnasked` shows the
 * first such file of a short list without a press, beside an Output to check against it.
 */
export function JobInputFiles(props: {
  jobId: string;
  files: readonly InputFile[];
  shownUnasked: boolean;
}) {
  const showsPdf = createShowsPdf();
  const shownAs = (file: InputFile) => {
    const kind = kindOf(file);
    return kind === "pdf" && !showsPdf() ? undefined : kind;
  };
  const short = () => props.files.length <= FILES_SHOWN + 1;
  const [all, setAll] = createSignal(false);
  const listed = () => (all() || short() ? props.files : props.files.slice(0, FILES_SHOWN));
  // The file shown until the reader chooses: null once they hide it.
  const [chosen, setChosen] = createSignal<string | null>();
  const first = () =>
    props.shownUnasked && short()
      ? props.files.find((file) => shownAs(file) && file.sizeBytes <= SHOWN_UNASKED_BYTES)?.path
      : undefined;
  const shownPath = () => (chosen() === undefined ? first() : (chosen() ?? undefined));
  const shown = createMemo(() => {
    const path = shownPath();
    // The files never change, and a thousand of them need not each be tracked.
    const file = untrack(() => props.files.find((candidate) => candidate.path === path));
    const kind = file && shownAs(file);
    return file && kind ? { jobId: props.jobId, path: file.path, kind } : undefined;
  });
  return (
    <section class="input-files-section record-section" aria-labelledby="job-input-files">
      <h2 id="job-input-files">
        Input files
        <Show when={props.files.length > 1}>
          {" "}
          <span class="unit">{formatCount(props.files.length)}</span>
        </Show>
      </h2>
      <ul class="input-files">
        <For each={listed()} keyed={(file) => file.path}>
          {(file) => (
            <li>
              <a
                class="stands-alone font-mono wrap-anywhere"
                href={jobFileAddress(props.jobId, "inputs", file().path)}
                download={file().inlineMediaType === undefined}
              >
                {file().path}
              </a>
              <span class="whitespace-nowrap">{formatBytes(file().sizeBytes)}</span>
              <Show when={shownAs(file())}>
                <Button
                  variant="outline"
                  aria-expanded={shownPath() === file().path ? "true" : "false"}
                  aria-controls="job-input-file-view"
                  aria-label={`${shownPath() === file().path ? "Hide" : "Show"} ${file().path}`}
                  onClick={() => setChosen(shownPath() === file().path ? null : file().path)}
                >
                  {shownPath() === file().path ? "Hide" : "Show"}
                </Button>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={!short()}>
        <p class="-ml-2.5">
          <Button
            variant="ghost"
            aria-expanded={all() ? "true" : "false"}
            onClick={() => setAll(!all())}
          >
            {all()
              ? "Show the first files only"
              : `Show all ${formatCount(props.files.length)} files`}
          </Button>
        </p>
      </Show>
      <div id="job-input-file-view" class="file-view-place">
        <Show when={shown()} keyed>
          {(file) => (
            <Show
              when={file.kind !== "text" && file.kind}
              keyed
              fallback={<InputText jobId={file.jobId} path={file.path} />}
            >
              {(kind) => <LoadedFile jobId={file.jobId} path={file.path} kind={kind} />}
            </Show>
          )}
        </Show>
      </div>
    </section>
  );
}

/** A PDF or an image among the Input files, which the browser loads from the hub itself. */
function LoadedFile(props: { jobId: string; path: string; kind: "pdf" | "image" }) {
  const [failed, setFailed] = createSignal(false);
  const address = () => jobFileAddress(props.jobId, "inputs", props.path);
  const label = () => `Input file ${props.path}`;
  return (
    <Show when={!failed()} fallback={<Unread what={props.path} onRetry={() => setFailed(false)} />}>
      <div class="file-view framed" data-kind={props.kind}>
        <Show
          when={props.kind === "pdf"}
          fallback={<img src={address()} alt={label()} onError={() => setFailed(true)} />}
        >
          {/* The browser's own viewer, fitted to the pane's width and without its bar: the file's
              name above opens it whole. A frame reports no failed load, so the page looks at what
              it loaded, where the browser lets it: the hub answers a file it cannot give with
              Problem Details, which the frame would otherwise show as they came. */}
          <iframe
            src={`${address()}#view=FitH&toolbar=0&navpanes=0`}
            title={label()}
            onLoad={(event) => {
              if (event.currentTarget.contentDocument?.contentType.endsWith("json")) {
                setFailed(true);
              }
            }}
          />
        </Show>
      </div>
    </Show>
  );
}

/** A text file among the Input files, its text shown as a code block shows it. */
function InputText(props: { jobId: string; path: string }) {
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
        <div class="file-view framed" data-kind="text">
          <Skeleton class="size-full" />
          <p class="sr-only" role="status">
            Loading {props.path}
          </p>
        </div>
      }
    >
      <Match when={read.isError}>
        <Unread
          what={props.path}
          detail={hubFailureDetail(read.error)}
          onRetry={() => void read.refetch()}
        />
      </Match>
      <Match when={read.dataUpdatedAt}>
        <div class="file-view" data-kind="text">
          <CodeBlock>
            <CodeBlockContent wrap aria-label={`Input file ${props.path}`}>
              {read.data}
            </CodeBlockContent>
          </CodeBlock>
        </div>
      </Match>
    </Switch>
  );
}
