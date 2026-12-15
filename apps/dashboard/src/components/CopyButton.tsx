import type { JSX } from "@solidjs/web";
import { announce, prepareAnnouncements } from "@ui-sdk/core";
import { asError } from "contract";
import { createSignal } from "solid-js";

import { buttonVariants } from "~/components/ui/button";
import {
  CodeBlock,
  CodeBlockContent,
  CodeBlockLine,
  CodeBlockFooter,
} from "~/components/ui/code-block";

/**
 * A button that copies `text`, such as a command or a key shown beside it, then says it did. Where
 * the browser does not allow it, as on a page served over plain HTTP from another machine, it says
 * to select the text and copy it, which the text beside it allows.
 */
type CopyButtonProps = {
  text: string;
  label: string;
  accessibleLabel?: string;
  /** Show the text for manual copying where it would otherwise be hidden, as with invitation links. */
  showTextOnFailure?: boolean;
  /** The ID of what the button's purpose depends on, such as a note that the text is shown once. */
  describedBy?: string;
  buttonRef?: (button: HTMLButtonElement) => void;
};

export function CopyButton(props: CopyButtonProps) {
  const [result, setResult] = createSignal<{ text: string; message: string; manual?: boolean }>();

  async function copy() {
    const text = props.text;
    try {
      // Absent outside a secure context, which the catch also takes.
      await navigator.clipboard.writeText(text);
      show({ text, message: "Copied." });
    } catch (error) {
      console.error(asError(error));
      show({
        text,
        manual: props.showTextOnFailure,
        message: "This browser did not allow copying here: select the text and copy it.",
      });
    }
  }

  function show(next: { text: string; message: string; manual?: boolean }) {
    setResult(next);
    announce(next.message);
  }

  return (
    <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <button
        class={buttonVariants({ variant: "outline" })}
        type="button"
        aria-label={props.accessibleLabel}
        aria-describedby={props.describedBy}
        ref={(element) => {
          // Some screen readers announce only into a live region that was there before.
          prepareAnnouncements(element.ownerDocument);
          props.buttonRef?.(element);
        }}
        onClick={() => void copy()}
      >
        {props.label}
      </button>
      {result()?.text === props.text && (
        <>
          <span class="text-xs text-muted-foreground">{result()?.message}</span>
          {result()?.manual && (
            <CodeBlock size="sm">
              <CodeBlockContent
                wrap
                class="select-all data-wrap:wrap-anywhere"
                aria-label="Invitation link"
              >
                {props.text}
              </CodeBlockContent>
            </CodeBlock>
          )}
        </>
      )}
    </div>
  );
}

/** Keep marks inline in one grid item so selecting the block copies the exact command or link. */
export function CopyableCode(
  props: Pick<CopyButtonProps, "text" | "label" | "describedBy" | "buttonRef"> & {
    name: string;
    children: JSX.Element;
  },
) {
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap class="select-all data-wrap:wrap-anywhere" aria-label={props.name}>
        <CodeBlockLine>{props.children}</CodeBlockLine>
      </CodeBlockContent>
      <CodeBlockFooter>
        <CopyButton
          text={props.text}
          label={props.label}
          describedBy={props.describedBy}
          buttonRef={props.buttonRef}
        />
      </CodeBlockFooter>
    </CodeBlock>
  );
}
