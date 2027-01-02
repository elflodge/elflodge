import { createServer } from "node:https";

import { generateCa } from "@anthropic-ai/sandbox-runtime";

/**
 * An HTTPS service at `host`, a loopback address, on a port of its own, that answers each request
 * with the headers it was sent, in JSON. This process trusts any certificate from here on, as the
 * service makes its own.
 */
export async function startHttpsService(host = "127.0.0.1") {
  const { certPem, keyPem } = generateCa();
  const server = createServer({ key: keyPem, cert: certPem }, ({ headers }, response) =>
    response.end(JSON.stringify(headers)),
  );
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The service has no port");
  return {
    /** As a Secret for it names it. */
    host,
    url: `https://${host}:${address.port}/`,
    /** What lets jobs reach it: they may not reach the Runner's machine otherwise. */
    exception: { range: `${host}/32`, port: address.port },
    close: () => server.close(),
  };
}
