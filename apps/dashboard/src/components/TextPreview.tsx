import { size } from "effect/Iterable";
import { linesIterator } from "effect/String";
import { Show, createMemo, createSignal, flush, onSettled } from "solid-js";

import { Button } from "~/components/ui/button";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockLine,
  CodeBlockFooter,
} from "~/components/ui/code-block";

import { formatCount } from "../format.ts";

export function countLines(text: string) {
  return size(linesIterator(text));
}

/**
 * Whether the text in the element `measured` takes is taller than its `--job-preview-lines`, and
 * the limit then: by rendered lines, as one logical line can fill a phone screen when it wraps.
 */
function createLineLimit() {
  const [limitExceeded, setLimitExceeded] = createSignal<number>();
  let text: HTMLElement | undefined;
  onSettled(() => {
    const element = text;
    if (!element) return undefined;
    const observer = new ResizeObserver(() => {
      const style = getComputedStyle(element);
      const limit = Number(style.getPropertyValue("--job-preview-lines"));
      setLimitExceeded(
        element.offsetHeight > limit * parseFloat(style.lineHeight) + 1 ? limit : undefined,
      );
    });
    observer.observe(element);
    // Its place can change the limit, as the job page does when a job ends: what clips the text
    // then changes height, though the text itself may not.
    if (element.parentElement) observer.observe(element.parentElement);
    return () => observer.disconnect();
  });
  return {
    limitExceeded,
    measured: (element: HTMLElement) => {
      text = element;
    },
  };
}

/** The button under a shortened text that shows all of it, and shortens it again. */
function WholeTextButton(props: {
  controls: string;
  text: string;
  limit: number;
  expanded: boolean;
  onToggle: (expanded: boolean) => void;
  wholeTextLabel?: string;
}) {
  const lines = createMemo(() => countLines(props.text));
  return (
    <Button
      variant="ghost"
      type="button"
      aria-controls={props.controls}
      aria-expanded={props.expanded ? "true" : "false"}
      onClick={(event) => {
        const shortening = props.expanded;
        props.onToggle(!shortening);
        if (shortening) {
          flush();
          event.currentTarget.scrollIntoView({ block: "nearest" });
        }
      }}
    >
      {props.expanded
        ? "Show the first lines only"
        : lines() > props.limit
          ? `Show all ${formatCount(lines())} lines`
          : (props.wholeTextLabel ?? "Show the whole text")}
    </Button>
  );
}

/** Shorten the text by rendered lines: one logical line can fill a phone screen when it wraps. */
export function TextPreview(props: {
  id: string;
  text: string;
  label: string;
  wraps?: boolean;
  wholeTextLabel?: string;
}) {
  const { limitExceeded, measured } = createLineLimit();
  const [expanded, setExpanded] = createSignal(false);
  return (
    <CodeBlock class="preview mt-2">
      <CodeBlockContent id={props.id} wrap={props.wraps} aria-label={props.label}>
        <CodeBlockLine ref={measured}>{props.text}</CodeBlockLine>
      </CodeBlockContent>
      <Show when={limitExceeded()} keyed>
        {(limit) => (
          <CodeBlockFooter class="justify-center">
            <WholeTextButton
              controls={props.id}
              text={props.text}
              limit={limit}
              expanded={expanded()}
              onToggle={setExpanded}
              wholeTextLabel={props.wholeTextLabel}
            />
          </CodeBlockFooter>
        )}
      </Show>
    </CodeBlock>
  );
}

/**
 * Text a person wrote for the agent, its instructions or a job's input, as an Event shows a message:
 * in the sans, wrapping, its line breaks and spaces kept. Shortened as `TextPreview` shortens, to
 * the lines its place gives it in `--job-preview-lines`.
 */
export function WrittenText(props: { id: string; text: string }) {
  const { limitExceeded, measured } = createLineLimit();
  const [expanded, setExpanded] = createSignal(false);
  return (
    <div class="preview written">
      <p id={props.id} class="preview-text max-w-prose whitespace-pre-wrap">
        <span class="block" ref={measured}>
          {props.text}
        </span>
      </p>
      <Show when={limitExceeded()} keyed>
        {(limit) => (
          <p class="mt-1 -ml-2.5">
            <WholeTextButton
              controls={props.id}
              text={props.text}
              limit={limit}
              expanded={expanded()}
              onToggle={setExpanded}
            />
          </p>
        )}
      </Show>
    </div>
  );
}
