/**
 * @fileoverview One log line for every request answered for staff: an Organization Admin, an operator key or the
 * report agent. It says who, through which session, from which address, which path and with what status; the
 * logger adds the time. Reads are included: they change nothing, so nothing else records them.
 *
 * The query string is left out, because a search names a person. Calls another service makes with a staff
 * member's token are logged too, with that service's address.
 */

import type {AppContext} from "../../types/hono.types"
import {currentCaller} from "../../services/request-context"

const REPORT_AGENT_PATH = "/api/agent/"

export function logStaffRequest(c: AppContext): void {
  const principal = c.get("principal")
  let caller: Record<string, string>
  if (principal?.kind === "user" && principal.isOrganizationAdmin) caller = {mentraUserId: principal.mentraUserId, via: principal.via}
  else if (principal?.kind === "credential" && principal.credentialKind === "organization") caller = {credentialId: principal.credentialId, via: "key"}
  else if (c.req.path.startsWith(REPORT_AGENT_PATH)) caller = {via: "report_agent"}
  else return
  c.var.logger.info({...caller, ...currentCaller(), status: c.res.status}, "staff request")
}
