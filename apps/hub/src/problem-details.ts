import { encodeJsonPointerSegment } from "@orpc/json-schema";
import { getDynamicPathParams, getOpenAPIMeta, type OpenAPIMeta } from "@orpc/openapi";
import {
  DEFAULT_ERROR_STATUS,
  onError,
  ORPCError,
  ValidationError,
  type AnyORPCError,
} from "@orpc/server";
import type { StandardHandlerInterceptor } from "@orpc/server/standard";
import { getOwn } from "@orpc/shared";
import { errorStatusMap, problemDetailsSchema, withErrorData, type RequestProblem } from "contract";
import { problemDetails, type ProblemDetails } from "hono-problem-details";
import { prettifyError } from "zod/mini";

import { InvalidInput } from "./invalid-input.ts";

// The API's errors as RFC 9457 Problem Details (ADR 0023): oRPC's errors through the handler's
// encoder here, and errors outside oRPC through the same library's handler in the app.

/** Locate validation issues in the HTTP request the caller can correct. */
export function requestProblemsFromIssues(
  route: OpenAPIMeta,
  issues: ValidationError["issues"],
): RequestProblem[] {
  const params = route.path && getDynamicPathParams(route.path);
  const bodyless = route.method === "GET" || route.method === "HEAD";

  // Compact input merges URL parameters into the body or query before validation.
  function compactSource(first: PropertyKey | undefined) {
    if (bodyless) return "query";
    return params?.some(({ parameterName }) => parameterName === first) ? "params" : "body";
  }

  return issues.map(({ message: detail, path }): RequestProblem => {
    if (!path) return { detail };
    const keys = path.map((part) => (typeof part === "object" ? part.key : part));
    if (keys.some((key) => typeof key === "symbol")) return { detail };
    const [source, ...fields] =
      route.inputStructure === "detailed" ? keys : [compactSource(keys[0]), ...keys];
    const [name] = fields;
    switch (source) {
      case "headers":
        return typeof name === "string" ? { detail, header: name } : { detail };
      case "query":
      case "params":
        return typeof name === "string" ? { detail, parameter: name } : { detail };
      case "body":
        if (route.requestBodyHint !== undefined && route.requestBodyHint !== "json")
          return { detail };
        return {
          detail,
          pointer: fields.map((key) => "/" + encodeJsonPointerSegment(String(key))).join(""),
        };
      default:
        return { detail };
    }
  });
}

export const locateRequestProblems: StandardHandlerInterceptor<object> = onError(
  (error, options) => {
    if (
      !(error instanceof ORPCError) ||
      (error.code !== "BAD_REQUEST" && error.code !== "UNPROCESSABLE_CONTENT")
    )
      return;
    // Module refusals with their own public detail carry the paths as InvalidInput. A
    // ValidationError would replace that detail with Zod's formatted issue list.
    const issues =
      error.cause instanceof ValidationError
        ? error.cause.issues
        : error.cause instanceof InvalidInput
          ? error.cause.problems
          : undefined;
    const route = getOpenAPIMeta(options.procedure);
    if (!issues || !route?.path) return;
    const entries = requestProblemsFromIssues(route, issues);
    if (
      entries.some(
        ({ pointer, parameter, header }) => (pointer ?? parameter ?? header) !== undefined,
      )
    )
      throw withErrorData(error, { errors: entries });
  },
);

export function toProblemDetails(
  error: AnyORPCError,
): ProblemDetails & { errors?: RequestProblem[] } {
  // No contract error declares data. Only the request validation interceptor supplies errors.
  const errors = problemDetailsSchema.shape.errors.safeParse(error.data?.errors);
  const { problemDetails: document } = problemDetails({
    status: statusOf(error.code),
    detail: detailOf(error),
  });
  return errors.success && errors.data ? { ...document, errors: errors.data } : document;
}

/** The status oRPC's handler answers `code` with, including its default for codes it does not know. */
function statusOf(code: string): number {
  return getOwn(errorStatusMap, code) ?? DEFAULT_ERROR_STATUS;
}

/**
 * What a caller learns beyond the status. Invalid input lists its problems, one per line in Zod's
 * format, as oRPC's recipe shows. Otherwise only errors the contract declares for the call are
 * public, and only with a message of their own; anything else, such as the hub's own output failing
 * its schema, answers with its title alone.
 */
function detailOf(error: AnyORPCError): string | undefined {
  if (error.code === "BAD_REQUEST" && error.cause instanceof ValidationError) {
    return prettifyError(error.cause);
  }
  // An error created without a message carries oRPC's default for its code, which the title says.
  const hasOwnMessage = error.message !== new ORPCError(error.code).message;
  return error.defined && hasOwnMessage ? error.message : undefined;
}
