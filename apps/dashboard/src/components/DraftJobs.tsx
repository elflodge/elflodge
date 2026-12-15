import type { JSX } from "@solidjs/web";
import { announce, prepareAnnouncements } from "@ui-sdk/core";
import {
  AlertDialog,
  AlertDialogDescription,
  createConfirm,
  type AlertDialogController,
} from "@ui-sdk/solid/alert-dialog";
import { FileInput, FileInputDropzone, FileInputTrigger } from "@ui-sdk/solid/file-input";
import { For, Show, createSignal, flush } from "solid-js";

import {
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogFooter,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { inputClass } from "~/components/ui/input";
import { textareaClass } from "~/components/ui/textarea";

import {
  type DraftJob,
  FOLDER_READ_LIMIT,
  fileJobs,
  mayLackFolderFiles,
  typedJob,
} from "../batch-draft.ts";
import { focusNextRemove } from "../form.ts";
import { formatBytes } from "../format-bytes.ts";
import { formatCount, plural } from "../format.ts";
import { FieldGroup } from "./Field.tsx";
import { FieldError } from "./FieldError.tsx";

/**
 * A job of the draft as the page lists it: what the form cannot say. `key` names its row for as long
 * as it is listed. What is typed in its fields lives in the form alone, which `jobsOf` reads.
 */
export type DraftRow = {
  readonly key: number;
  /** The Custom ID it was added with, its field's starting value. */
  readonly customId: string;
  /** Why the hub would refuse its file, known when it was added. */
  readonly problems: readonly string[];
} & ({ readonly kind: "typed" } | { readonly kind: "file"; readonly file: File });

const draftInput = "min-w-0 space-y-1 @max-xl:col-span-2 @max-xl:col-start-2 @max-xl:row-start-2";

/**
 * The jobs of `rows` as `data`, a snapshot of the form, holds them, each row's fields read by its
 * place in the list.
 */
export function jobsOf(data: FormData, rows: readonly DraftRow[]): DraftJob[] {
  // FormData's `get` looks through every entry, so a thousand rows are read from one index.
  const values = new Map(data);
  const text = (name: string) => {
    const value = values.get(name);
    return typeof value === "string" ? value : "";
  };
  return rows.map((row, at) => {
    const customId = text(`jobs[${at}][customId]`);
    return row.kind === "file"
      ? { kind: "file", customId, file: row.file }
      : { kind: "typed", customId, input: text(`jobs[${at}][input]`) };
  });
}

/** The distinct lines of `words`, joined, or undefined for none: one problem told twice shows once. */
function wordsOf(...words: readonly (string | undefined)[]) {
  const lines = new Set(words.flatMap((part) => part?.split("\n") ?? []));
  return [...lines].join("\n") || undefined;
}

/** Why a send stopped at a row, at the part of it concerned. */
export interface RowRefusal {
  readonly customId?: string;
  readonly input?: string;
  readonly file?: string;
}

/**
 * The ID of the control of the row `key` that carries the words for `part`, which a link to the
 * row leads to: the Custom ID field, the Input or the file group.
 */
export function rowControlId(key: number, part: keyof RowRefusal = "customId") {
  return `draft-job-${key}-${part === "customId" ? "id" : part}`;
}

/**
 * The Jobs of a Batch draft: Add files (the chooser, or files dropped on or pasted into the
 * group), Add a job, Remove all, then a list of jobs, each with its Custom ID,
 * its typed input or its file, and Remove. What a row cannot send is told at it.
 */
export function DraftJobs(props: {
  rows: readonly DraftRow[];
  /** The jobs as the form last gave them, so a new typed job takes a Custom ID none has. */
  jobs: readonly DraftJob[];
  /** Custom IDs another row has, by row, in the contract's words. */
  repeated: ReadonlyMap<number, string>;
  refusals: ReadonlyMap<number, RowRefusal>;
  /** A refusal of the jobs as a whole. */
  error?: string;
  pending: boolean;
  /** The ID of what follows the list, where its skip link leads. */
  after: string;
  /** The hint's words. */
  hint: JSX.Element;
  onAdd: (jobs: DraftJob[]) => void;
  /** Takes out the row `key`, or every row. */
  onRemove: (key: "all" | number) => void;
  /** A row's field `part` is being edited, which ends a refusal there. */
  onEdited: (key: number, part: "customId" | "input") => void;
  /** A send got no answer, so the hub may have a Batch with these jobs, which Remove all says. */
  mayHaveBatch: boolean;
}) {
  const confirmRemoveAll = createConfirm<undefined>();
  // Told from the add that may have missed a dropped folder's files until the rows next change.
  const [lacking, setLacking] = createSignal(false);
  const lackingWords = `A dropped folder is read up to ${formatCount(FOLDER_READ_LIMIT)} files, so some of its files may not have been added.`;
  let addFilesButton: HTMLButtonElement | undefined;
  let addJobButton: HTMLButtonElement | undefined;
  let removeAllButton: HTMLButtonElement | undefined;

  function add(jobs: DraftJob[], words: (first: number, last: number) => string, mayLack = false) {
    if (props.pending || !jobs.length) return;
    const first = props.rows.length + 1;
    props.onAdd(jobs);
    setLacking(mayLack);
    flush();
    const added = props.rows.slice(first - 1);
    const refused = added.filter((row) => row.problems.length || props.repeated.has(row.key));
    announce(
      [
        words(first, first + jobs.length - 1),
        refused.length &&
          `${formatCount(refused.length)} ${plural(refused.length, "cannot be sent: it says why at its row.", "cannot be sent: each says why at its row.")}`,
        mayLack && lackingWords,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  function addFiles(files: readonly File[]) {
    const jobs = fileJobs(files);
    add(
      jobs,
      (first, last) =>
        jobs.length === 1
          ? `1 file added as job ${formatCount(first)}.`
          : `${formatCount(jobs.length)} files added as jobs ${formatCount(first)} to ${formatCount(last)}.`,
      mayLackFolderFiles(files),
    );
  }
  function addTyped() {
    const job = typedJob(props.jobs);
    add([job], (first) => `Job ${formatCount(first)} added.`);
    const added = props.rows.at(-1);
    if (added) document.getElementById(rowControlId(added.key, "input"))?.focus();
  }
  function remove(row: DraftRow, number: number, button: HTMLElement) {
    focusNextRemove(button, addJobButton);
    props.onRemove(row.key);
    setLacking(false);
    announce(`Job ${formatCount(number)} removed.`);
  }
  async function removeAll() {
    if (!(await confirmRemoveAll())) return;
    // Answered once the dialog has closed and returned focus to Remove all, so focus can move on from
    // it, as it goes with the rows.
    const count = props.rows.length;
    props.onRemove("all");
    setLacking(false);
    announce(plural(count, "Job 1 removed.", `All ${formatCount(count)} jobs removed.`));
    flush();
    addFilesButton?.focus();
  }

  return (
    <>
      {/* Each choice, drop or paste is taken from `added` and the change canceled, so the part keeps
          no files and the same file chosen again is added again. Canceling also leaves unsaid the
          part's own "1 file accepted.", which the words about the rows replace. */}
      <FileInput
        multiple
        disabled={props.pending}
        onValueChange={(_, details) => {
          details.cancel();
          addFiles(details.added);
        }}
      >
        <FileInputDropzone class="group/drop">
          {/* Draw around the fieldset so the highlight meets its legend. */}
          <FieldGroup
            class="group-data-dragging/drop:bg-muted group-data-dragging/drop:outline-1 group-data-dragging/drop:outline-offset-8 group-data-dragging/drop:outline-dashed group-data-dragging/drop:outline-input"
            label="Jobs"
            hint={props.hint}
            error={props.error}
          >
            <div class="controls">
              <FileInputTrigger
                ref={(element) => {
                  // Some screen readers announce only into a live region that was there before.
                  prepareAnnouncements(element.ownerDocument);
                  addFilesButton = element;
                }}
                // UI SDK's Button, so that, disabled while the form is pending, it keeps the focus it
                // has, as the group's other buttons do; the part's own trigger would lose it.
                render={(trigger, state) => (
                  <Button
                    variant="outline"
                    {...trigger}
                    disabled={state.disabled}
                    focusableWhenDisabled
                  />
                )}
              >
                Add files
              </FileInputTrigger>
              <Button
                variant="outline"
                ref={(element) => {
                  addJobButton = element;
                }}
                disabled={props.pending}
                focusableWhenDisabled
                onClick={addTyped}
              >
                Add a job
              </Button>
              <Show when={props.rows.length}>
                <Button
                  variant="outline"
                  ref={(element) => {
                    removeAllButton = element;
                  }}
                  disabled={props.pending}
                  focusableWhenDisabled
                  onClick={() => void removeAll()}
                >
                  Remove all
                </Button>
              </Show>
            </div>
            <Show when={lacking()}>
              <p class="note">{lackingWords}</p>
            </Show>
            {/* Shown in place of the note on no jobs while files are held over the group, by the
                stylesheet: a note taken out under the pointer as the drop ends the drag would leave
                the drop to no zone. */}
            <p class="note hidden font-medium text-foreground group-data-dragging/drop:block">
              Drop the files to add a job for each.
            </p>
            <Show when={!props.rows.length}>
              <p class="note group-data-dragging/drop:hidden">
                No jobs yet. Files can also be dropped here.
              </p>
            </Show>
            <Show when={props.rows.length}>
              <a class="skip-list" href={`#${props.after}`}>
                Skip the jobs
              </a>
              <div class="@container">
                <div class="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 wrap-anywhere @xl:grid-cols-[auto_minmax(0,1fr)_minmax(0,2fr)_auto]">
                  <span class="font-medium">Job</span>
                  <span class="font-medium">Custom ID</span>
                  <span class="hidden font-medium @xl:block">Input or file</span>
                  <ol
                    role="list"
                    aria-label="The Batch’s jobs"
                    class="col-span-full grid grid-cols-subgrid divide-y"
                  >
                    <For each={props.rows} keyed={(row) => row.key}>
                      {(row, index) => {
                        // Read once: the fields hold what the member types, which the rows follow.
                        const first = row();
                        const id = `draft-job-${first.key}`;
                        const number = () => index() + 1;
                        // What the row tells since it was added, and the last send's refusals, which
                        // the page's own check can repeat.
                        const idError = () =>
                          wordsOf(
                            props.repeated.get(first.key),
                            props.refusals.get(first.key)?.customId,
                          );
                        const holdsError = () => {
                          const current = row();
                          const refusal = props.refusals.get(first.key);
                          return current.kind === "file"
                            ? wordsOf(...current.problems, refusal?.file)
                            : wordsOf(refusal?.input);
                        };
                        // A draft can mount 1,000 rows at once. Native controls keep that fast and
                        // let each row supply its own accessible names, focus targets and errors.
                        return (
                          <li
                            id={id}
                            class="col-span-full grid grid-cols-subgrid items-start gap-y-2 py-2"
                          >
                            <span class="pt-1.5 text-end font-mono text-sm text-muted-foreground">
                              {formatCount(number())}
                            </span>
                            <div class="space-y-1">
                              <input
                                class={inputClass}
                                id={rowControlId(first.key, "customId")}
                                name={`jobs[${index()}][customId]`}
                                aria-label={`Custom ID of job ${number()}`}
                                aria-invalid={idError() ? "true" : undefined}
                                aria-describedby={idError() ? `${id}-id-error` : undefined}
                                defaultValue={first.customId}
                                required
                                spellcheck={false}
                                autocapitalize="off"
                                readonly={props.pending}
                                onInput={() => props.onEdited(first.key, "customId")}
                              />
                              <Show when={idError()} keyed>
                                {(words) => (
                                  <p class="field-error" id={`${id}-id-error`}>
                                    <FieldError>{words}</FieldError>
                                  </p>
                                )}
                              </Show>
                            </div>
                            <Show
                              when={first.kind === "file" && first}
                              fallback={
                                <div class={draftInput}>
                                  <textarea
                                    class={textareaClass}
                                    id={rowControlId(first.key, "input")}
                                    name={`jobs[${index()}][input]`}
                                    aria-label={`Input of job ${number()}`}
                                    aria-invalid={holdsError() ? "true" : undefined}
                                    aria-describedby={
                                      holdsError() ? `${id}-input-error` : undefined
                                    }
                                    // Three rows: a short input shows whole, a longer one scrolls.
                                    rows={3}
                                    required
                                    readonly={props.pending}
                                    onInput={() => props.onEdited(first.key, "input")}
                                  />
                                  <Show when={holdsError()} keyed>
                                    {(words) => (
                                      <p class="field-error" id={`${id}-input-error`}>
                                        <FieldError>{words}</FieldError>
                                      </p>
                                    )}
                                  </Show>
                                </div>
                              }
                            >
                              {(job) => (
                                // A refused file's group holds the focus a refusal moves to it.
                                <div
                                  id={rowControlId(first.key, "file")}
                                  role="group"
                                  aria-labelledby={`${id}-filename`}
                                  class={["group pt-1.5", draftInput]}
                                  aria-invalid={holdsError() ? "true" : undefined}
                                  aria-describedby={holdsError() ? `${id}-file-error` : undefined}
                                  tabindex={holdsError() ? -1 : undefined}
                                >
                                  <span id={`${id}-filename`} class="flex justify-between gap-3">
                                    <span
                                      class="truncate font-mono group-aria-invalid:text-destructive"
                                      title={job().file.name}
                                    >
                                      {job().file.name}
                                    </span>{" "}
                                    <span class="whitespace-nowrap">
                                      {formatBytes(job().file.size)}
                                    </span>
                                  </span>
                                  <Show when={holdsError()} keyed>
                                    {(words) => (
                                      <p class="field-error" id={`${id}-file-error`}>
                                        <FieldError>{words}</FieldError>
                                      </p>
                                    )}
                                  </Show>
                                </div>
                              )}
                            </Show>

                            <Button
                              variant="outline"
                              class="col-end-[-1] row-start-1"
                              aria-label={`Remove job ${number()}`}
                              disabled={props.pending}
                              focusableWhenDisabled
                              onClick={(event) => remove(row(), number(), event.currentTarget)}
                            >
                              Remove
                            </Button>
                          </li>
                        );
                      }}
                    </For>
                  </ol>
                </div>
              </div>
            </Show>
          </FieldGroup>
        </FileInputDropzone>
      </FileInput>
      <RemoveAllDialog
        controller={confirmRemoveAll.controller}
        opener={() => removeAllButton}
        jobs={props.rows.length}
        mayHaveBatch={props.mayHaveBatch}
        typedInputs={props.jobs.filter((job) => job.kind === "typed" && job.input !== "").length}
        files={props.rows.some((row) => row.kind === "file")}
      />
    </>
  );
}

/**
 * Asks before every row goes, saying what is lost and what is not. `mayHaveBatch`: a send got no
 * answer, so the hub may have a Batch with these jobs. Not `ConfirmDialog`, whose confirming button
 * runs a request and waits for the hub: removing rows sends nothing, so Remove all asks through
 * `createConfirm` and removes them once the answer is in.
 */
function RemoveAllDialog(props: {
  controller: AlertDialogController<undefined>;
  /** Remove all, where focus returns. */
  opener: () => HTMLElement | undefined;
  jobs: number;
  mayHaveBatch: boolean;
  typedInputs: number;
  files: boolean;
}) {
  const jobs = () => `${formatCount(props.jobs)} ${plural(props.jobs, "job", "jobs")}`;
  return (
    <AlertDialog
      controller={props.controller}
      // Into the body, as `ConfirmDialog` does and for its reason; out of the page's form too, so
      // none of its buttons can submit it.
      container={document.body}
    >
      {/* Opened from code, it would return focus to what had it at the press, which is not Remove all
          when the press does not focus it, as a click does not in Safari. */}
      <AlertDialogContent finalFocus={props.opener}>
        <AlertDialogTitle class="wrap-anywhere">
          {plural(props.jobs, "Remove the job?", `Remove all ${jobs()}?`)}
        </AlertDialogTitle>
        <AlertDialogDescription class="dialog-b">
          {/* After a lost answer the hub may have them, and removing rows here removes nothing there. */}
          {props.mayHaveBatch
            ? ""
            : `${plural(props.jobs, "It has", "They have")} not been submitted. `}
          Removing {plural(props.jobs, "it", "them")} here loses{" "}
          {props.typedInputs
            ? `the ${formatCount(props.typedInputs)} ${plural(props.typedInputs, "input", "inputs")} you typed and `
            : ""}
          every Custom ID you changed{props.files ? "; the files stay on your computer." : "."}
          {props.mayHaveBatch ? " A Batch the hub may already have keeps its jobs." : ""}
        </AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel>{plural(props.jobs, "Keep it", "Keep them")}</AlertDialogCancel>
          <AlertDialogAction variant="destructive">Remove {jobs()}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
