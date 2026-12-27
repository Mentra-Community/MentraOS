/**
 * @fileoverview Per-request context middleware.
 *
 * Runs first on every request inside `/api/*`. Its responsibilities:
 *
 *   1. Assign a request ID. Use the inbound `X-Request-Id` header if the
 *      caller (frontend, proxy, another service) already chose one so traces
 *      chain across hops; otherwise mint a fresh ULID. Echoed back in the
 *      response header so the client can correlate too.
 *
 *   2. Attach a per-request child logger pre-bound with `reqId`, method, and
 *      path. Handlers should log via `c.var.logger` rather than the root
 *      logger so every log line in a request is automatically correlated.
 *      The path never includes the query string: sign-in callbacks
 *      (`/api/admin/auth/callback?code=…&state=…`) carry authorization codes there.
 *
 *   3. Run the rest of the request with that id as the current request id
 *      (`services/request-context.ts`), so services without the Hono context,
 *      such as the workspace audit trail, can record it, and with the
 *      caller's address, for the log lines that name one.
 *
 *   4. Log requests answered for staff (`staff-request-log.ts`).
 */

import { createMiddleware } from "hono/factory";
import { ulid } from "ulid";
import { createLogger } from "@mentra/cloud-shared";
import { callerAddresses, runWithRequestId } from "../../services/request-context";
import type { AppEnv } from "../../types/hono.types";
import { logStaffRequest } from "./staff-request-log";

const rootLogger = createLogger("core");

/**
 * Only the third part, for routes outside `/api/*` that issue tokens (the sign-in server and the Mentra MCP):
 * their log lines name the address too. The request gets a fresh id and no header.
 */
export const callerContext = createMiddleware<AppEnv>((c, next) =>
  runWithRequestId(ulid(), next, callerAddresses((name) => c.req.header(name))),
);

export const requestContext = createMiddleware<AppEnv>(async (c, next) => {
  const incoming = c.req.header("x-request-id");
  const reqId = incoming && incoming.length <= 64 ? incoming : ulid();

  c.set("reqId", reqId);
  c.set(
    "logger",
    rootLogger.child({
      reqId,
      method: c.req.method,
      path: c.req.path,
    }),
  );

  c.header("x-request-id", reqId);

  await runWithRequestId(
    reqId,
    async () => {
      await next();
      logStaffRequest(c);
    },
    callerAddresses((name) => c.req.header(name)),
  );
});
