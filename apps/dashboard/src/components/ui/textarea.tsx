import { type ComponentProps } from "@solidjs/web";
import { Textarea as SdkTextarea } from "@ui-sdk/solid/textarea";
import { omit } from "solid-js";

import { cn } from "~/lib/utils";

type TextareaProps = ComponentProps<typeof SdkTextarea>;

// Also drawn on the draft job rows' textareas, which stay native for speed.
const textareaClass =
  "rounded-lg border border-input bg-transparent px-2.5 py-2 text-base transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:bg-input/50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 aria-invalid:focus-visible:border-ring aria-invalid:focus-visible:ring-ring/50 dark:aria-invalid:focus-visible:border-ring md:text-sm dark:bg-input/30 dark:disabled:bg-input/80 read-only:bg-muted dark:read-only:bg-muted dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 flex min-h-16 w-full outline-none focus-visible:outline-hidden placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50";

const Textarea = (props: TextareaProps) => {
  const others = omit(props, "class", "rows");
  return (
    <SdkTextarea
      class={cn(textareaClass, props.rows == null && "field-sizing-content", props.class)}
      rows={props.rows}
      {...others}
    />
  );
};

export { Textarea, textareaClass, type TextareaProps };
