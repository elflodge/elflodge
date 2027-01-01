import { PageHeader } from "~/components/PageHeader.tsx";
import { Item, ItemContent, ItemGroup } from "~/components/ui/item";
import { Skeleton } from "~/components/ui/skeleton";

import { buttonClass } from "../button.ts";
export function LoadingRunners() {
  return (
    <>
      <PageHeader title="Runners">
        <button class={buttonClass({ variant: "default" })} type="button" disabled>
          Add Runner
        </button>
      </PageHeader>
      <ItemGroup aria-busy="true">
        {Array.from({ length: 3 }, () => (
          <Item role="listitem" variant="outline" aria-hidden="true">
            <ItemContent class="gap-3">
              <Skeleton class="h-5 w-48 max-w-full" />
              <Skeleton class="h-3 w-24" />
              <Skeleton class="h-7 w-28" />
            </ItemContent>
          </Item>
        ))}
      </ItemGroup>
      <p class="sr-only" role="status">
        Loading Runners
      </p>
    </>
  );
}
