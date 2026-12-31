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
import { cn } from "~/lib/utils";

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

// The classes that shorten a text, in full, as Tailwind makes only those it finds written out. They
// clip inside the padding, so the whole text stays measurable, and selecting it cannot scroll a
// shortened one past its first lines.
const CODE_SHORTENED = {
  8: "[&>code]:max-h-[8lh] [&>code]:overflow-y-clip",
  30: "[&>code]:max-h-[30lh] [&>code]:overflow-y-clip",
};
const TEXT_SHORTENED = {
  6: "max-h-[6lh] overflow-y-clip",
  20: "max-h-[20lh] overflow-y-clip",
};

/**
 * A text shortened to `lines` rendered lines, as one logical line can fill a phone screen when it
 * wraps, with a button for the rest.
 */
export function TextPreview(props: {
  id: string;
  text: string;
  label: string;
  lines: keyof typeof CODE_SHORTENED;
  wraps?: boolean;
  wholeTextLabel?: string;
}) {
  const { lines, measured } = createRenderedLines();
  const [expanded, setExpanded] = createSignal(false);
  return (
    <CodeBlock class="mt-2">
      <CodeBlockContent
        id={props.id}
        wrap={props.wraps}
        aria-label={props.label}
        class={cn(!expanded() && CODE_SHORTENED[props.lines])}
      >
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
 * A little narrower than prose elsewhere, so a job's input keeps its lines in the column it moves to
 * when the job succeeds.
 */
export function WrittenText(props: {
  id: string;
  text: string;
  lines: keyof typeof TEXT_SHORTENED;
}) {
  const { lines, measured } = createRenderedLines();
  const [expanded, setExpanded] = createSignal(false);
  return (
    <div>
      <p
        id={props.id}
        class={cn(
          "max-w-[33rem] whitespace-pre-wrap wrap-anywhere",
          !expanded() && TEXT_SHORTENED[props.lines],
        )}
      >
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
