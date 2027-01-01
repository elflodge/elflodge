import { buttonVariants } from "~/components/ui/button";
import { cn } from "~/lib/utils";

/**
 * Button's classes for what looks like one and is drawn by another part: a dialog's trigger, a link.
 * Merged, as Button merges its own: joined as `buttonVariants` gives them, the base's transparent
 * border takes the place of the outline variant's.
 */
export const buttonClass = (options?: Parameters<typeof buttonVariants>[0]) =>
  cn(buttonVariants(options));
