import { Link } from "@tanstack/solid-router";
import { Show } from "solid-js";

import {
  Breadcrumb,
  BreadcrumbList,
  BreadcrumbItem,
  BreadcrumbSeparator,
} from "~/components/ui/breadcrumb";

import { listPages } from "../list-pages.ts";

export function RecordCrumbs(props: { to: keyof typeof listPages; batchId?: string }) {
  return (
    <Breadcrumb aria-label="Where this is">
      <BreadcrumbList>
        <BreadcrumbItem>
          {/* A prefix match would mark the parent list as the current page of this record. */}
          <Link class="stands-alone" to={props.to} activeOptions={{ exact: true }}>
            {listPages[props.to].title}
          </Link>
        </BreadcrumbItem>
        <Show when={props.batchId} keyed>
          {(id) => (
            <BreadcrumbItem class="min-w-0">
              <BreadcrumbSeparator />
              <Link
                class="cut font-mono stands-alone"
                title={id}
                to="/batches/$id"
                params={{ id: id }}
              >
                {id}
              </Link>
            </BreadcrumbItem>
          )}
        </Show>
      </BreadcrumbList>
    </Breadcrumb>
  );
}
