import type {ActiveDeployment} from "@/services/deployment/types"

import {profileAccountActions} from "./accountActions"

const manifest = {} as ActiveDeployment["manifest"]
const consumer: ActiveDeployment = {kind: "consumer", source: "embedded", manifest}
const companySignIn: ActiveDeployment = {
  ...consumer,
  companySignIn: {source: "microsoft", email: "person@company.example"},
}
const workspace: ActiveDeployment = {
  kind: "workspace",
  source: "manual",
  workspaceOrigin: "https://mentra.company.example",
  manifestUrl: "https://mentra.company.example/.well-known/mentra.json",
  manifest,
  activatedAt: "2026-12-18T00:00:00.000Z",
}

describe("profileAccountActions", () => {
  it("lets a Mentra account change its password and email", () => {
    expect(profileAccountActions(consumer, "email")).toEqual({
      createdAt: true,
      changePassword: true,
      changeEmail: true,
      requestDataExport: true,
      deleteAccount: true,
    })
  })

  it.each(["google", "apple"])("leaves a %s sign-in's password and email to that provider", (provider) => {
    expect(profileAccountActions(consumer, provider)).toEqual({
      createdAt: true,
      changePassword: false,
      changeEmail: false,
      requestDataExport: true,
      deleteAccount: true,
    })
  })

  it("offers a company sign-in the phone's data export and the deletion of its Mentra data", () => {
    for (const provider of ["microsoft-entra", null]) {
      expect(profileAccountActions(companySignIn, provider)).toEqual({
        createdAt: false,
        changePassword: false,
        changeEmail: false,
        requestDataExport: true,
        deleteAccount: true,
      })
    }
  })

  it("offers no account actions in a workspace", () => {
    expect(profileAccountActions(workspace, "microsoft-entra")).toEqual({
      createdAt: false,
      changePassword: false,
      changeEmail: false,
      requestDataExport: false,
      deleteAccount: false,
    })
  })
})
