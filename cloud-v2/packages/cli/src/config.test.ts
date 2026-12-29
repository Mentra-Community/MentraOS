import {expect, test} from "bun:test"

import {getConfig, isLoopbackHttp, normalizeUrl} from "./config"

test("plain HTTP is accepted only to this machine: 127.0.0.1, localhost and [::1]", () => {
  // The URL parser keeps an IPv6 hostname's brackets, so "[::1]" is what the check sees.
  expect(new URL("http://[::1]:3003/").hostname).toBe("[::1]")
  for (const url of ["http://127.0.0.1:3003", "http://localhost:3003", "http://[::1]:3003"]) {
    expect(isLoopbackHttp(new URL(url))).toBe(true)
    expect(normalizeUrl(`${url}/`, "MENTRA_CORE_URL")).toBe(url)
  }
  for (const url of ["http://[::2]:3003", "http://127.0.0.2:3003", "http://core.example", "http://localhost.example"]) {
    expect(isLoopbackHttp(new URL(url))).toBe(false)
    expect(() => normalizeUrl(url, "MENTRA_CORE_URL")).toThrow("must be an HTTPS URL")
  }
  expect(normalizeUrl("https://core.mentraglass.com/", "MENTRA_CORE_URL")).toBe("https://core.mentraglass.com")
})

test("--env names one of Mentra's Cores and its dev relay; --core-url any other Core, without one", () => {
  expect(getConfig({env: "prod"})).toMatchObject({
    coreUrl: "https://core.mentraglass.com",
    name: "prod",
    coreArgs: "--env prod",
    devRelay: "https://mentra.run",
  })
  expect(getConfig({env: "staging"})).toMatchObject({
    coreUrl: "https://core.staging.us-west-2.mentraglass.com",
    devRelay: "https://staging.mentra.run",
  })
  expect(getConfig({env: "dev"})).toMatchObject({
    coreUrl: "https://core.dev.us-west-2.mentraglass.com",
    devRelay: "https://dev.mentra.run",
  })
  expect(getConfig({coreUrl: "http://localhost:3000/"})).toMatchObject({
    coreUrl: "http://localhost:3000",
    name: "http://localhost:3000",
    coreArgs: "--core-url http://localhost:3000",
    devRelay: null,
  })
  expect(() => getConfig({coreUrl: "http://core.example.test"})).toThrow("--core-url must be an HTTPS URL")
})

test("there is no default Core, and none is read from the environment", () => {
  const saved = process.env.MENTRA_CORE_URL
  process.env.MENTRA_CORE_URL = "https://core.mentraglass.com"
  try {
    expect(() => getConfig({})).toThrow("Choose the environment: --env prod")
  } finally {
    if (saved === undefined) delete process.env.MENTRA_CORE_URL
    else process.env.MENTRA_CORE_URL = saved
  }
  expect(() => getConfig({env: "prod", coreUrl: "https://core.example.test"})).toThrow("not both")
  expect(() => getConfig({env: "toString"})).toThrow('Unknown environment "toString"')
})

test("the sign-in server comes from MENTRA_CLI_OIDC_ISSUER and MENTRA_CLI_CLIENT_ID", () => {
  const saved = [process.env.MENTRA_CLI_OIDC_ISSUER, process.env.MENTRA_CLI_CLIENT_ID]
  process.env.MENTRA_CLI_OIDC_ISSUER = "https://account.example.test"
  process.env.MENTRA_CLI_CLIENT_ID = "mentra-cli"
  try {
    expect(getConfig({env: "dev"})).toMatchObject({oidcIssuer: "https://account.example.test", cliClientId: "mentra-cli"})
  } finally {
    for (const [name, value] of [["MENTRA_CLI_OIDC_ISSUER", saved[0]], ["MENTRA_CLI_CLIENT_ID", saved[1]]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})
