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

/** How many lines the text in the element given to `measured` takes as the browser wraps it. */
function createRenderedLines() {
  const [lines, setLines] = createSignal(0);
  let text: HTMLElement | undefined;
  onSettled(() => {
    const element = text;
    if (!element) return undefined;
    const observer = new ResizeObserver(() => {
      setLines(Math.round(element.offsetHeight / parseFloat(getComputedStyle(element).lineHeight)));
    });
    observer.observe(element);
    return () => observer.disconnect();
  });
  return {
    lines,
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

/**
 * A text shortened to `lines` rendered lines, as one logical line can fill a phone screen when it
 * wraps, with a button for the rest.
 */
export function TextPreview(props: {
  id: string;
  text: string;
  label: string;
  lines: number;
  wraps?: boolean;
  wholeTextLabel?: string;
}) {
  const { lines, measured } = createRenderedLines();
  const [expanded, setExpanded] = createSignal(false);
  return (
    <CodeBlock class="preview mt-2" style={{ "--preview-lines": props.lines }}>
      <CodeBlockContent id={props.id} wrap={props.wraps} aria-label={props.label}>
        <CodeBlockLine ref={measured}>{props.text}</CodeBlockLine>
      </CodeBlockContent>
      <Show when={lines() > props.lines}>
        <CodeBlockFooter class="justify-center">
          <WholeTextButton
            controls={props.id}
            text={props.text}
            limit={props.lines}
            expanded={expanded()}
            onToggle={setExpanded}
            wholeTextLabel={props.wholeTextLabel}
          />
        </CodeBlockFooter>
      </Show>
    </CodeBlock>
  );
}

/**
 * Text a person wrote for the agent, its instructions or a job's input, as an Event shows a message:
 * in the sans, wrapping, its line breaks and spaces kept. Shortened as `TextPreview` shortens.
 */
export function WrittenText(props: { id: string; text: string; lines: number }) {
  const { lines, measured } = createRenderedLines();
  const [expanded, setExpanded] = createSignal(false);
  return (
    <div class="preview" style={{ "--preview-lines": props.lines }}>
      <p id={props.id} class="preview-text max-w-prose whitespace-pre-wrap wrap-anywhere">
        <span class="block" ref={measured}>
          {props.text}
        </span>
      </p>
      <Show when={lines() > props.lines}>
        <p class="mt-1 -ml-2.5">
          <WholeTextButton
            controls={props.id}
            text={props.text}
            limit={props.lines}
            expanded={expanded()}
            onToggle={setExpanded}
          />
        </p>
      </Show>
    </div>
  );
}
