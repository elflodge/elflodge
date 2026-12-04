import { type ComponentProps } from "@solidjs/web";
import { Input as SdkInput } from "@ui-sdk/solid/input";

import { cn } from "~/lib/utils";

type InputProps = Omit<ComponentProps<typeof SdkInput>, "class"> & {
  class?: string;
};

// Also drawn on native inputs that FieldControl renders, and on the draft job rows' inputs, which
// stay native for speed.
const inputClass =
  "h-8 touch:min-h-11 rounded-lg border border-input bg-transparent px-2.5 py-1 text-base transition-colors file:h-6 file:text-sm file:font-medium focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:bg-input/50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 dark:disabled:bg-input/80 read-only:bg-muted dark:read-only:bg-muted dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 w-full min-w-0 outline-none file:inline-flex file:border-0 file:bg-transparent file:text-foreground placeholder:text-muted-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50";

const Input = (props: InputProps) => <SdkInput {...props} class={cn(inputClass, props.class)} />;

export { Input, inputClass, type InputProps };
