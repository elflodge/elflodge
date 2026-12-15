import { size } from "effect/Iterable";
import { linesIterator } from "effect/String";
import { Show, createMemo, createSignal, flush, onSettled } from "solid-js";

import { buttonVariants } from "~/components/ui/button";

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
    <div class="preview mt-2">
      <pre
        id={props.id}
        class={["code", { wraps: !!props.wraps }]}
        tabindex="0"
        aria-label={props.label}
      >
        <code>
          <span
            ref={(element) => {
              text = element;
            }}
          >
            {props.text}
          </span>
        </code>
      </pre>
      <Show when={limitExceeded()} keyed>
        {(limit) => (
          <button
            class={buttonVariants({ variant: "outline", class: "mt-1" })}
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
          </button>
        )}
      </Show>
    </div>
  );
}
