/**
 * @fileoverview The request being served, for code that has no Hono context.
 *
 * `requestContext` (the `/api/*` middleware that assigns each request its id) runs the rest of the
 * request inside {@link runWithRequestId}, so anything that request calls, however deep, can read
 * the id with {@link currentRequestId}. Workspace audit events use it to record which request
 * caused them. Outside a request (startup jobs, scripts, tests calling services directly) there
 * is none.
 *
 * {@link currentCaller} is where the request came from, for log lines: the address that connected and the
 * session it was authenticated with, once a gate has said which ({@link noteSession}).
 */

import {AsyncLocalStorage} from "node:async_hooks"

/** Where a request came from. IDs and addresses only, never a token. */
export interface RequestCaller {
  /** The address that connected to the ingress. */
  address: string | null
  /** The address a proxy in front of the ingress names. Whoever connects directly can write anything here. */
  proxiedFor?: string
  /** The session or grant the request was authenticated with. */
  sessionId?: string
}

const storage = new AsyncLocalStorage<{requestId: string; caller: RequestCaller}>()

/** Run `fn` with `requestId` as the current request's id. */
export function runWithRequestId<T>(requestId: string, fn: () => T, caller: RequestCaller = {address: null}): T {
  return storage.run({requestId, caller: {...caller}}, fn)
}

/** The id of the request being served, or null outside one. */
export function currentRequestId(): string | null {
  return storage.getStore()?.requestId ?? null
}

/** Where the request being served came from; empty outside one. */
export function currentCaller(): Partial<RequestCaller> & {reqId?: string} {
  const store = storage.getStore()
  return store ? {reqId: store.requestId, ...store.caller} : {}
}

/** Record the session the current request was authenticated with. */
export function noteSession(sessionId: string | null | undefined): void {
  const store = storage.getStore()
  if (store && sessionId) store.caller.sessionId = sessionId
}

/** The caller's addresses, from the headers the ingress and a proxy in front of it set. */
export function callerAddresses(header: (name: string) => string | undefined): RequestCaller {
  const address = header("x-forwarded-for")?.split(",").at(-1)?.trim().slice(0, 64) || null
  const proxiedFor = header("cf-connecting-ip")?.trim().slice(0, 64)
  return {address, ...(proxiedFor && proxiedFor !== address ? {proxiedFor} : {})}
}
