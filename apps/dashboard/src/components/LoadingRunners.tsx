import { Skeleton } from "~/components/ui/skeleton";
import { buttonVariants } from "~/components/ui/button";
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
      <ul class="runners" aria-busy="true">
        {Array.from({ length: 3 }, () => (
          <li class="runner" aria-hidden="true">
            <div>
              <Skeleton class="my-1 h-5 w-48" />
              <Skeleton class="h-3 w-24" />
            </div>
            <div>
              <Skeleton class="h-3" />
              <Skeleton class="h-3 w-[70%]" />
              <Skeleton class="h-3 w-[70%]" />
            </div>
          </li>
        ))}
      </ul>
      <p class="vh" role="status">
        Loading Runners
      </p>
    </>
  );
}
