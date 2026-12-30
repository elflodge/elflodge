// The build for browsers that are not the latest: the default one needs the newest language features.
import {
  AnnotationEditorType,
  AnnotationMode,
  GlobalWorkerOptions,
  getDocument,
  version,
} from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
// After the build above, whose exports it takes from a global.
import { EventBus, PDFLinkService, PDFViewer } from "pdfjs-dist/legacy/web/pdf_viewer.mjs";

import { DASHBOARD_ASSETS } from "../../hub/src/dashboard.ts";

import "./styles/pdf.css";

GlobalWorkerOptions.workerSrc = workerUrl;

/** Where the build puts the files PDF.js loads when a PDF needs them (vite.config.ts). */
const files = `${import.meta.env.BASE_URL}${DASHBOARD_ASSETS}/pdfjs-${version}/`;

/**
 * Draws the PDF at `address` into `container`, an absolutely positioned `div` that holds another,
 * fitted to its width, until `signal` aborts. Settles once the first page is laid out, or rejects
 * when the PDF cannot be read.
 *
 * With PDF.js rather than the browser's own viewer, as the file may come from a stranger: there, a
 * link in it can take the whole tab to another site, and its scripts can raise dialogs. Here links
 * to elsewhere are off, and scripts run only with a scripting manager, which it is not given.
 */
export async function showPdf(container: HTMLDivElement, address: string, signal: AbortSignal) {
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus });
  linkService.externalLinkEnabled = false;
  const options = {
    container,
    eventBus,
    linkService,
    // Draws what a form was filled in with, as part of the page and not as fields to edit.
    annotationMode: AnnotationMode.ENABLE,
    annotationEditorMode: AnnotationEditorType.DISABLE,
    enableAutoLinking: false,
    // The icons of notes in a PDF.
    imageResourcesPath: `${files}images/`,
    // Stops the viewer watching its container. Its types leave this out, which an object passed by
    // name may.
    abortSignal: signal,
  };
  const viewer = new PDFViewer(options);
  linkService.setViewer(viewer);
  // PDF.js makes each page a stop for the Tab key; the container, which scrolls them, is one already.
  eventBus.on(
    "textlayerrendered",
    ({ source }: { source: { textLayer?: { div: HTMLElement } } }) => {
      if (source.textLayer) source.textLayer.div.tabIndex = -1;
    },
  );
  const loading = getDocument({
    url: address,
    cMapUrl: `${files}cmaps/`,
    iccUrl: `${files}iccs/`,
    standardFontDataUrl: `${files}standard_fonts/`,
    wasmUrl: `${files}wasm/`,
  });
  const resized = new ResizeObserver(() => {
    if (viewer.pagesCount > 0) viewer.currentScaleValue = "page-width";
  });
  signal.addEventListener("abort", () => {
    resized.disconnect();
    viewer.setDocument(null);
    void loading.destroy();
  });
  const document = await loading.promise;
  signal.throwIfAborted();
  viewer.setDocument(document);
  linkService.setDocument(document);
  // Only the second rejects when the first page cannot be read.
  await Promise.race([viewer.firstPagePromise, viewer.pagesPromise]);
  signal.throwIfAborted();
  // Reports the size it starts from too, which fits the first page.
  resized.observe(container);
}
