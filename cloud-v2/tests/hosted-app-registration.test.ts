/**
 * @fileoverview Mentra's multitenant Microsoft app registration
 * (`deploy/azure/hosted-app/register.ts`): what a company's one admin approval
 * grants. `/adminconsent` grants exactly `requiredResourceAccess`, so
 * everything the Mentra App and Core ask Microsoft for must be listed there,
 * or employees meet a consent screen (or are blocked) after the company
 * connected.
 */

import {randomUUID} from "node:crypto"
import {readFileSync} from "node:fs"
import {join} from "node:path"

import {describe, expect, test} from "bun:test"

import {desiredManifest, type HostedAppConfig} from "../deploy/azure/hosted-app/register"
import {CONNECT_ROLE, SESSION_SCOPE} from "../packages/core/src/services/microsoft/app"
import {COMPANY_APPROVED_PERMISSIONS, COMPANY_INTUNE_APPROVED_PERMISSION, INTUNE_MAM_APP_ID} from "../packages/protocol/src/company-sign-in"

const GRAPH_APP_ID = "00000003-0000-0000-c000-000000000000"
const ACS_APP_ID = "1fd5118e-2576-4263-8130-9503064c837a"
const GRAPH = ["openid", "profile", "email", "offline_access", "User.Read", "User.Read.All", "People.Read", "Presence.Read.All"]
// The Mentra App's Teams calling scopes (`mobile/src/services/deployment/resolver.ts`).
const ACS = ["Teams.ManageCalls", "Teams.ManageChats"]

const config = JSON.parse(readFileSync(join(import.meta.dir, "../deploy/azure/hosted-app/hosted-app.json"), "utf8")) as HostedAppConfig
const scopes = (values: string[]) => values.map(value => ({id: randomUUID(), value}))

describe("the hosted app registration", () => {
  const appId = randomUUID()
  const graphScopes = scopes([...GRAPH, "Mail.Read"])
  const acsScopes = scopes(ACS)
  const sessionScopeId = randomUUID()
  const connectRoleId = randomUUID()
  const manifest = desiredManifest(
    config,
    {appId, api: {oauth2PermissionScopes: [{id: sessionScopeId, value: SESSION_SCOPE}]}, appRoles: [{id: connectRoleId, value: CONNECT_ROLE}]},
    graphScopes,
    acsScopes,
  ) as {
    requiredResourceAccess: Array<{resourceAppId: string; resourceAccess: Array<{id: string; type: string}>}>
    groupMembershipClaims: string
  }
  const access = (resource: string) => manifest.requiredResourceAccess.find(entry => entry.resourceAppId === resource)?.resourceAccess ?? []
  const ids = (list: Array<{id: string; value: string}>, values: string[]) => values.map(value => list.find(scope => scope.value === value)!.id)

  test("one admin approval covers the phone's session scope and Core's Connect role", () => {
    expect(access(appId)).toEqual([
      {id: sessionScopeId, type: "Scope"},
      {id: connectRoleId, type: "Role"},
    ])
  })

  test("and every delegated Graph and Teams calling permission, nothing more and no Graph application permission", () => {
    expect(access(GRAPH_APP_ID)).toEqual(ids(graphScopes, GRAPH).map(id => ({id, type: "Scope"})))
    expect(access(ACS_APP_ID)).toEqual(ids(acsScopes, ACS).map(id => ({id, type: "Scope"})))
    expect(manifest.requiredResourceAccess.map(entry => entry.resourceAppId).sort()).toEqual([appId, GRAPH_APP_ID, ACS_APP_ID].sort())
  })

  test("never Intune's permission: a directory without Intune couldn't approve Mentra at all", () => {
    expect(access(INTUNE_MAM_APP_ID)).toEqual([])
    expect(COMPANY_APPROVED_PERMISSIONS).not.toContain(COMPANY_INTUNE_APPROVED_PERMISSION)
  })

  test("tokens carry the person's directory roles for the connect page's admin check", () => {
    expect(manifest.groupMembershipClaims).toBe("DirectoryRole")
  })

  test("scope and role IDs stay the same across runs", () => {
    const again = desiredManifest(
      config,
      {appId, api: {oauth2PermissionScopes: [{id: sessionScopeId, value: SESSION_SCOPE}]}, appRoles: [{id: connectRoleId, value: CONNECT_ROLE}]},
      graphScopes,
      acsScopes,
    ) as typeof manifest
    expect(again.requiredResourceAccess).toEqual(manifest.requiredResourceAccess)
  })
})
