import { buttonVariants } from "~/components/ui/button";
import { Item, ItemContent, ItemGroup } from "~/components/ui/item";
import { Skeleton } from "~/components/ui/skeleton";
export function LoadingRunners() {
  return (
    <>
      <div class="head">
        <h1>Runners</h1>
        <div class="controls">
          <button class={buttonVariants({ variant: "default" })} type="button" disabled>
            Add Runner
          </button>
        </div>
      </div>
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
