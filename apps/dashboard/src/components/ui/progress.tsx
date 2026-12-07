import { type ComponentProps } from "@solidjs/web";
import {
  Progress as SdkProgress,
  ProgressTrack as SdkProgressTrack,
  ProgressIndicator as SdkProgressIndicator,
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
export { Progress };
