import { defaultServerConditions, defineConfig } from "vite-plus";

export default defineConfig({
  // The extension adapter's source, under the condition its exports give it in the workspace
  // (ADR 0006); outside the workspace, Node loads its build.
  ssr: { resolve: { conditions: ["@elflodge/source", ...defaultServerConditions] } },
  pack: {
    // The package exports its TypeScript source, like `contract` (ADR 0006); the build is only for
    // starting a Runner with `start`.
    entry: ["src/main.ts", "src/secret-worker.ts"],
    dts: false,
    // `contract` exports TypeScript source, which the built Runner must not have to load. Bundled, it
    // is a dev dependency, so `pnpm deploy` leaves it out of the image. As a runtime one it would
    // bring a second copy of pi-ai, over which pnpm 12.11 refuses to deploy (pnpm/pnpm#16807).
    deps: { alwaysBundle: ["contract"] },
  },
});
