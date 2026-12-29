/**
 * @fileoverview The connect attempt's cookie, `__Host-mentra_connect` (HttpOnly,
 * Secure, SameSite=Lax, Path=/) on the Portal's origin, for a connect
 * (`connect.api.ts`) and for an Intune approval started in Settings
 * (`company-sign-in.api.ts`). Both come back from Microsoft to
 * `/api/portal/connect/approved` as a top-level GET, which Lax cookies follow.
 */

import {deleteCookie, getCookie, setCookie} from "hono/cookie"

import {CONNECT_ATTEMPT_TTL_MS} from "../../services/microsoft/connect.service"
import type {PortalSite} from "../../services/signin/portal-signin.service"
import type {AppContext} from "../../types/hono.types"

function cookieName(portal: PortalSite): string {
  return portal.secureCookies ? "__Host-mentra_connect" : "mentra_connect"
}

export function readConnectCookie(c: AppContext, portal: PortalSite): string | undefined {
  return getCookie(c, cookieName(portal))
}

export function setConnectCookie(c: AppContext, portal: PortalSite, value: string): void {
  setCookie(c, cookieName(portal), value, {
    httpOnly: true,
    secure: portal.secureCookies,
    sameSite: "Lax",
    path: "/",
    maxAge: Math.floor(CONNECT_ATTEMPT_TTL_MS / 1000),
  })
}

export function clearConnectCookie(c: AppContext, portal: PortalSite): void {
  deleteCookie(c, cookieName(portal), {path: "/", secure: portal.secureCookies})
}
