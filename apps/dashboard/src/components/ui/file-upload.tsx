// Inline SVG icons from Lucide (https://lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors.
import type { ComponentProps } from "@solidjs/web";
import * as FileInputPrimitive from "@ui-sdk/solid/file-input";
import { omit } from "solid-js";

import { Button, type ButtonProps } from "~/components/ui/button";
import { cn } from "~/lib/utils";

type FileUploadProps = Omit<ComponentProps<typeof FileInputPrimitive.FileInput>, "class"> & {
  class?: string;
};

const FileUpload = (props: FileUploadProps) => (
  <FileInputPrimitive.FileInput
    {...props}
    class={cn("relative flex w-full min-w-0 flex-col gap-3", props.class)}
  />
);

type FileUploadTriggerProps = Omit<
  ComponentProps<typeof FileInputPrimitive.FileInputTrigger>,
  "class" | "render"
> &
  Pick<ButtonProps, "variant" | "size"> & {
    class?: string;
  };

const FileUploadTrigger = (props: FileUploadTriggerProps) => {
  const others = omit(props, "variant", "size");
  return (
    <FileInputPrimitive.FileInputTrigger
      {...others}
      // The picker is unavailable during submission. Keep focus on the trigger
      // and let Button expose the disabled state to assistive technology.
      render={(part, state) => (
        <Button
          {...part}
          disabled={state.disabled}
          focusableWhenDisabled
          variant={props.variant ?? "outline"}
          size={props.size ?? "default"}
        />
      )}
    />
  );
};

type FileUploadDropzoneProps = Omit<
  ComponentProps<typeof FileInputPrimitive.FileInputDropzone>,
  "class"
> & {
  class?: string;
};

const FileUploadDropzone = (props: FileUploadDropzoneProps) => (
  <FileInputPrimitive.FileInputDropzone
    {...props}
    class={cn(
      "gap-4 rounded-xl border-dashed p-6 flex w-full min-w-0 flex-col items-center justify-center border text-center text-balance transition-colors has-aria-invalid:border-destructive data-drag-accept:border-ring data-drag-accept:bg-muted/50 data-drag-reject:border-destructive data-drag-reject:bg-destructive/5 data-disabled:opacity-50",
      props.class,
    )}
  />
);

export {
  FileUpload,
  FileUploadDropzone,
  FileUploadTrigger,
  type FileUploadProps,
  type FileUploadDropzoneProps,
  type FileUploadTriggerProps,
};
