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

/** Shorten the text by rendered lines: one logical line can fill a phone screen when it wraps. */
export function TextPreview(props: {
  id: string;
  text: string;
  label: string;
  wraps?: boolean;
  wholeTextLabel?: string;
}) {
  const lines = createMemo(() => countLines(props.text));
  const [limitExceeded, setLimitExceeded] = createSignal<number>();
  const [expanded, setExpanded] = createSignal(false);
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
    return () => observer.disconnect();
  });

  return (
    <CodeBlock size="sm" class="preview mt-2">
      <CodeBlockContent
        id={props.id}
        wrap={props.wraps}
        class="data-wrap:wrap-anywhere"
        aria-label={props.label}
      >
        <CodeBlockLine
          ref={(element) => {
            text = element;
          }}
        >
          {props.text}
        </CodeBlockLine>
      </CodeBlockContent>
      <Show when={limitExceeded()} keyed>
        {(limit) => (
          <CodeBlockFooter class="justify-center">
            <Button
              variant="ghost"
              type="button"
              aria-controls={props.id}
              aria-expanded={expanded() ? "true" : "false"}
              onClick={(event) => {
                const shortening = expanded();
                setExpanded(!shortening);
                if (shortening) {
                  flush();
                  event.currentTarget.scrollIntoView({ block: "nearest" });
                }
              }}
            >
              {expanded()
                ? "Show the first lines only"
                : lines() > limit
                  ? `Show all ${formatCount(lines())} lines`
                  : (props.wholeTextLabel ?? "Show the whole text")}
            </Button>
          </CodeBlockFooter>
        )}
      </Show>
    </CodeBlock>
  );
}
