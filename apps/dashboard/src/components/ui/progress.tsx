import { type ComponentProps } from "@solidjs/web";
import {
  Progress as SdkProgress,
  ProgressTrack as SdkProgressTrack,
  ProgressIndicator as SdkProgressIndicator,
  ProgressLabel as SdkProgressLabel,
  ProgressValue as SdkProgressValue,
} from "@ui-sdk/solid/progress";
import { omit } from "solid-js";

import { cn } from "~/lib/utils";
type ProgressProps = Omit<ComponentProps<typeof SdkProgress>, "class"> & {
  class?: string;
};
const Progress = (props: ProgressProps) => {
  const others = omit(props, "class", "children");
  return (
    <SdkProgress class={cn("w-full", props.class)} {...others}>
      {props.children}
      <SdkProgressTrack class="h-1 rounded-full bg-muted relative overflow-hidden forced-colors:outline">
        <SdkProgressIndicator class="bg-primary h-full w-(--progress-value) transition-all forced-colors:bg-[CanvasText] forced-colors:forced-color-adjust-none" />
      </SdkProgressTrack>
    </SdkProgress>
  );
};
type ProgressLabelProps = Omit<ComponentProps<typeof SdkProgressLabel>, "class"> & {
  class?: string;
};
const ProgressLabel = (props: ProgressLabelProps) => (
  <SdkProgressLabel {...props} class={cn("text-sm font-medium", props.class)} />
);
type ProgressValueProps = Omit<ComponentProps<typeof SdkProgressValue>, "class"> & {
  class?: string;
};
const ProgressValue = (props: ProgressValueProps) => (
  <SdkProgressValue
    {...props}
    class={cn("ml-auto text-sm text-muted-foreground tabular-nums", props.class)}
  />
);
export {
  Progress,
  ProgressLabel,
  ProgressValue,
  type ProgressLabelProps,
  type ProgressProps,
  type ProgressValueProps,
};
