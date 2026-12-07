import { useRouter } from "@tanstack/solid-router";
import type { ErrorComponentProps } from "@tanstack/solid-router";
import { asError } from "contract";

import { Button } from "~/components/ui/button";

import { FallbackPage } from "./FallbackPage.tsx";
import { Notice } from "./Notice.tsx";

export function DefaultCatchBoundary(props: ErrorComponentProps<unknown>) {
  const router = useRouter();

  return (
    <FallbackPage heading="This page could not be shown">
      <Notice role="alert">{asError(props.error).message}</Notice>
      <p>
        <Button variant="default" onClick={() => router.invalidate()}>
          Try again
        </Button>
      </p>
    </FallbackPage>
  );
}
