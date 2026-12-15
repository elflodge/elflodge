import { Link } from "@tanstack/solid-router";

import { FallbackPage } from "./FallbackPage.tsx";

export function NotFound() {
  return (
    <FallbackPage heading="Page not found">
      <p class="intro">The page you are looking for does not exist.</p>
      <p class="intro">
        <Link to="/" class="stands-alone">
          Home
        </Link>
      </p>
    </FallbackPage>
  );
}
