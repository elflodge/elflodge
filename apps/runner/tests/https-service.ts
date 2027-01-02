import { execFileSync } from "node:child_process";
import { createServer } from "node:https";

/**
 * An HTTPS service on a loopback port of its own that answers each request with the headers it was
 * sent, in JSON. This process trusts any certificate from here on, as the service makes its own.
 */
export async function startHttpsService() {
  const request = "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2";
  const names = ["-subj", "/CN=service", "-addext", "subjectAltName=IP:127.0.0.1"];
  // The key and the certificate, one after the other, which Node reads each from the same text.
  const pem = execFileSync(
    "openssl",
    [...request.split(" "), ...names, "-keyout", "-", "-out", "-"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const server = createServer({ key: pem, cert: pem }, ({ headers }, response) =>
    response.end(JSON.stringify(headers)),
  );
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The service has no port");
  return {
    host: `127.0.0.1:${address.port}`,
    /** What lets jobs reach it: they may not reach the Runner's machine otherwise. */
    exception: { range: "127.0.0.1/32", port: address.port },
    close: () => server.close(),
  };
}
