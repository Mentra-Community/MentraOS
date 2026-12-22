#!/usr/bin/env node
import {createPrivateKey, createPublicKey} from "node:crypto"
import {readdirSync, readFileSync, statSync, writeFileSync} from "node:fs"
import path from "node:path"
import {fileURLToPath} from "node:url"

import {checkMapboxRuntime} from "./check-mapbox-runtime.mjs"

const DIRECT_ENV_PATTERN = /process\.env\.([A-Z][A-Z0-9_]*)/g
const PEM_BEGIN = /^-----BEGIN [A-Z0-9 ]+-----$/

function readJson(file) {
  return JSON.parse(readFileSync(path.resolve(file), "utf8"))
}

// `porter env pull` writes a multi-line value unquoted. Only PEM is read that
// way: `lines` starts after the block's BEGIN line, and is consumed up to its
// END line, with the blocks that directly follow (a certificate, then its key).
function pemBlocks(begin, lines) {
  const value = [begin]
  for (let header = begin; header; ) {
    const end = header.replace("BEGIN", "END")
    let line
    do {
      line = lines.shift()?.trim()
      if (line === undefined || (line !== end && !/^[A-Za-z0-9+/]+={0,2}$/.test(line))) {
        throw new Error("Environment file contains an incomplete or malformed PEM block")
      }
      value.push(line)
    } while (line !== end)
    header = PEM_BEGIN.test(lines[0]?.trim() ?? "") ? lines.shift().trim() : undefined
    if (header) value.push(header)
  }
  return value.join("\n")
}

export function parseEnvironmentFile(contents) {
  const values = {}
  const lines = contents.split(/\r?\n/)
  while (lines.length > 0) {
    const line = lines.shift().trim()
    if (!line || line.startsWith("#")) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!match) throw new Error("Environment file contains an unsupported line")
    let value = match[2]
    if (PEM_BEGIN.test(value)) value = pemBlocks(value, lines)
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    values[match[1]] = value.replaceAll("\\n", "\n")
  }
  return values
}

// The release scans the frozen source, which has no installed dependencies.
// Skipping node_modules gives the same keys from a checkout after `bun install`.
function filesUnder(directory) {
  const files = []
  for (const entry of readdirSync(directory)) {
    if (entry === "node_modules") continue
    const file = path.join(directory, entry)
    const stat = statSync(file)
    if (stat.isDirectory()) files.push(...filesUnder(file))
    else if (file.endsWith(".ts") && !file.endsWith(".test.ts")) files.push(file)
  }
  return files
}

export function directEnvironmentKeys(root) {
  const keys = new Set()
  for (const file of filesUnder(path.join(root, "cloud-v2/packages"))) {
    const source = readFileSync(file, "utf8")
    for (const match of source.matchAll(DIRECT_ENV_PATTERN)) keys.add(match[1])
  }
  return [...keys].sort()
}

export function classifiedContractKeys(contract) {
  const keys = new Set([
    ...Object.keys(contract.required || {}),
    ...(contract.optional || []),
    ...(contract.forbidden || []),
  ])
  for (const requirement of contract.requiredAnyOf || []) requirement.keys.forEach((key) => keys.add(key))
  for (const pair of contract.keyPairs || []) {
    keys.add(pair.privateKey)
    keys.add(pair.publicKey)
  }
  return keys
}

export function validateContractCoverage(contract, sourceKeys) {
  if (contract.schemaVersion !== 1 || typeof contract.contractVersion !== "string") {
    throw new Error("Unsupported production Cloud configuration contract")
  }
  const classified = classifiedContractKeys(contract)
  const missing = sourceKeys.filter((key) => !classified.has(key))
  if (missing.length > 0) throw new Error(`Unclassified Cloud V2 environment keys: ${missing.join(", ")}`)
  const overlaps = []
  for (const key of Object.keys(contract.required || {})) {
    if ((contract.optional || []).includes(key) || (contract.forbidden || []).includes(key)) overlaps.push(key)
  }
  if (overlaps.length > 0)
    throw new Error(`Cloud configuration keys have conflicting classifications: ${overlaps.join(", ")}`)
  const rules = [
    ...Object.entries(contract.required || {}).map(([id, rule]) => ({id, rule})),
    ...(contract.requiredAnyOf || []).map((rule) => ({id: rule.id, rule})),
  ]
  for (const {id, rule} of rules) {
    for (const [kind, client] of Object.entries(rule.clients || {})) {
      if (client.siteKey !== undefined && !contract.required?.[client.siteKey]) {
        throw new Error(`${id} checks the ${kind} client against ${client.siteKey}, which is not a required key`)
      }
    }
    const condition = rule.requiredWhen
    if (condition === undefined) continue
    const selector = contract.required?.[condition.key]
    const allowed = new Set([...(selector?.values || []), ...Object.values(selector?.valuesByEnvironment || {}).flat()])
    if (
      !selector ||
      selector.kind !== "enum" ||
      !Array.isArray(condition.values) ||
      condition.values.length === 0 ||
      condition.values.some((value) => !allowed.has(value))
    ) {
      throw new Error(`${id} is conditional on ${condition.key}, which is not a required enum offering those values`)
    }
  }
  return true
}

// A requirement with `requiredWhen` only applies while the selecting key holds
// one of the listed values (for example the runtime storage webhook secret and
// R2 credentials, which only matter when STORAGE_PROVIDER is r2 or s3). While
// inactive, the keys may still be present and are then validated as usual.
function requirementActive(rule, values) {
  const condition = rule.requiredWhen
  if (condition === undefined) return true
  return condition.values.includes(values[condition.key])
}

function parseUrl(value, protocols, label) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${label} is not a valid URL`)
  }
  if (!protocols.includes(url.protocol) || !url.hostname || url.hash) {
    throw new Error(`${label} has an unsafe or unsupported URL shape`)
  }
  return url
}

function validatePublicUrl(value, protocols, label) {
  const url = parseUrl(value, protocols, label)
  if (url.username || url.password) throw new Error(`${label} has an unsafe or unsupported URL shape`)
  return url
}

function validateConnectionUrl(value, protocols, label) {
  return parseUrl(value, protocols, label)
}

function validateValue(value, rule, label, environment) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} is missing or empty`)
  // Key material is validated structurally below; its base64 body can contain
  // any letter sequence, so the placeholder scan does not apply to it. Nor does
  // it apply to the sign-in clients: the CLI client registers loopback
  // callbacks, and the portal clients' callbacks are checked against their sites.
  const structuredRule = rule.kind === "private-key" || rule.kind === "public-key" || rule.kind === "oidc-clients"
  if (!structuredRule && /TBD|CHANGEME|localhost|127\.0\.0\.1/i.test(value))
    throw new Error(`${label} contains a placeholder or local value`)
  const values = rule.valuesByEnvironment?.[environment] || rule.values
  if (values && !values.includes(value)) throw new Error(`${label} is not an allowed ${environment} value`)
  if (rule.minLength !== undefined) {
    const entries = (rule.separator ? value.split(rule.separator) : [value]).map((entry) => entry.trim()).filter(Boolean)
    if (entries.length === 0 || entries.some((entry) => entry.length < rule.minLength)) {
      throw new Error(`${label} has an entry shorter than ${rule.minLength} characters`)
    }
  }
  if (rule.kind === "https-url") validatePublicUrl(value, ["https:"], label)
  if (rule.kind === "https-origin") {
    const url = validatePublicUrl(value.replace(/\/+$/, ""), ["https:"], label)
    if (url.search || url.pathname !== "/") throw new Error(`${label} must be an origin, with no path or query`)
  }
  if (rule.kind === "mongo-url") validateConnectionUrl(value, ["mongodb:", "mongodb+srv:"], label)
  if (rule.kind === "redis-url") validateConnectionUrl(value, ["redis:", "rediss:"], label)
  if (rule.kind === "integer" && (!/^\d+$/.test(value) || Number(value) < 1))
    throw new Error(`${label} is not positive integer text`)
  if (rule.kind === "json" || rule.kind === "oidc-clients") {
    try {
      JSON.parse(value)
    } catch {
      throw new Error(`${label} is not valid JSON`)
    }
  }
  if (rule.kind === "host" && (!/^[A-Za-z0-9.-]+$/.test(value) || !value.includes("."))) {
    throw new Error(`${label} is not a hostname`)
  }
  if (rule.kind === "private-key") {
    try {
      createPrivateKey(keyMaterial(value, "PRIVATE KEY"))
    } catch {
      throw new Error(`${label} is not a private key (PEM or PKCS#8 base64 body)`)
    }
  }
  if (rule.kind === "public-key") {
    try {
      createPublicKey(keyMaterial(value, "PUBLIC KEY"))
    } catch {
      throw new Error(`${label} is not a public key (PEM or SPKI base64 body)`)
    }
  }
}

// Core turns a portal's sign-in off, rather than failing to start, when its
// client is missing, has no secret, or does not register the portal's callback
// (portal-signin.service.ts portalClient). Check the same conditions here so
// such a configuration stops the release instead of reaching production.
function validateOidcClients(value, rule, values, label) {
  const clients = JSON.parse(value)
  if (!Array.isArray(clients)) throw new Error(`${label} is not a JSON array of clients`)
  for (const [kind, expected] of Object.entries(rule.clients || {})) {
    const client = clients.find((entry) => entry?.kind === kind)
    if (!client) throw new Error(`${label} has no ${kind} client`)
    // Every listed kind is a confidential client, which Core refuses without a secretEnv.
    if (typeof client.secretEnv !== "string" || client.secretEnv.trim() === "") {
      throw new Error(`${label}: the ${kind} client names no secretEnv`)
    }
    const secret = values[client.secretEnv]
    if (typeof secret !== "string" || secret.trim() === "") {
      throw new Error(`${label}: the ${kind} client's ${client.secretEnv} is missing or empty`)
    }
    if (secret.trim().length < (rule.secretMinLength ?? 1)) {
      throw new Error(`${label}: the ${kind} client's ${client.secretEnv} is shorter than ${rule.secretMinLength} characters`)
    }
    if (expected.siteKey !== undefined) {
      const site = values[expected.siteKey]
      if (typeof site !== "string" || site.trim() === "") throw new Error(`${expected.siteKey} is missing or empty`)
      const callback = `${validatePublicUrl(site, ["https:"], expected.siteKey).origin}${expected.callbackPath}`
      if (!Array.isArray(client.redirectUris) || !client.redirectUris.includes(callback)) {
        throw new Error(`${label}: the ${kind} client does not register the ${expected.siteKey} callback`)
      }
    }
  }
}

// Cloud V2 stores its Ed25519 signing keys as bare base64 PKCS#8 / SPKI bodies
// and rebuilds the PEM armour when loading them (signing-keys.service.ts
// toPem). Accept that form as well as full PEM, so the contract checks the
// same material the service will actually load.
export function keyMaterial(value, label) {
  const text = String(value).replace(/\\n/g, "\n").trim()
  if (text.includes("-----BEGIN ")) {
    // A PEM must be of the slot's own type: createPublicKey would happily
    // derive a public key from private material, but the service's
    // importSPKI would not, so private PEM in a public slot must fail here.
    const expected =
      label === "PUBLIC KEY" ? /^-----BEGIN (?:PUBLIC KEY|CERTIFICATE)-----/m : /^-----BEGIN [A-Z ]*PRIVATE KEY-----/m
    if (!expected.test(text)) throw new Error("not key material of the expected type")
    return text
  }
  if (!/^[A-Za-z0-9+/=\s]+$/.test(text)) throw new Error("not key material")
  return `-----BEGIN ${label}-----\n${text.replace(/\s+/g, "")}\n-----END ${label}-----`
}

export function validateProductionCloudConfig({contract, environment, values}) {
  if (!new Set(["staging", "prod"]).has(environment)) throw new Error(`Unsupported environment ${environment}`)
  validateContractCoverage(contract, [])
  const checks = []
  const isPresent = (key) => typeof values[key] === "string" && values[key].trim() !== ""
  for (const [key, rule] of Object.entries(contract.required)) {
    if (!requirementActive(rule, values) && !isPresent(key)) {
      checks.push({id: key, keys: [], status: "inactive", acceptanceTest: rule.acceptanceTest})
      continue
    }
    validateValue(values[key], rule, key, environment)
    if (rule.kind === "oidc-clients") validateOidcClients(values[key], rule, values, key)
    checks.push({id: key, keys: [key], status: "pass", acceptanceTest: rule.acceptanceTest})
  }
  for (const requirement of contract.requiredAnyOf || []) {
    const present = requirement.keys.filter(isPresent)
    if (present.length === 0) {
      if (!requirementActive(requirement, values)) {
        checks.push({id: requirement.id, keys: [], status: "inactive", acceptanceTest: requirement.acceptanceTest})
        continue
      }
      throw new Error(`${requirement.id} requires one of ${requirement.keys.join(", ")}`)
    }
    present.forEach((key) => validateValue(values[key], requirement, key, environment))
    checks.push({
      id: requirement.id,
      keys: present.sort(),
      status: "pass",
      acceptanceTest: requirement.acceptanceTest,
    })
  }
  for (const key of contract.forbidden || []) {
    if (typeof values[key] === "string" && values[key].trim() !== "")
      throw new Error(`${key} is forbidden in ${environment}`)
    checks.push({id: key, keys: [key], status: "absent", acceptanceTest: null})
  }
  for (const pair of contract.keyPairs || []) {
    let derived
    let supplied
    try {
      derived = createPublicKey(createPrivateKey(keyMaterial(values[pair.privateKey], "PRIVATE KEY"))).export({
        type: "spki",
        format: "pem",
      })
      supplied = createPublicKey(keyMaterial(values[pair.publicKey], "PUBLIC KEY")).export({
        type: "spki",
        format: "pem",
      })
    } catch {
      throw new Error(`${pair.id} contains an invalid key pair`)
    }
    if (derived !== supplied) throw new Error(`${pair.id} private and public keys do not correspond`)
    checks.push({
      id: pair.id,
      keys: [pair.privateKey, pair.publicKey],
      status: "pass",
      acceptanceTest: pair.acceptanceTest,
    })
  }
  return {
    schemaVersion: 1,
    kind: "production-cloud-config-validation",
    contractVersion: contract.contractVersion,
    environment,
    checks: checks.sort((left, right) => left.id.localeCompare(right.id)),
  }
}

function parseArgs(args) {
  const values = {}
  for (let index = 0; index < args.length; index += 2) {
    const option = args[index]
    const value = args[index + 1]
    if (!option?.startsWith("--") || value === undefined) throw new Error("Expected --name value pairs")
    values[option.slice(2)] = value
  }
  return values
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const root = path.resolve(args.root || process.cwd())
  const contract = readJson(args.contract)
  validateContractCoverage(contract, directEnvironmentKeys(root))
  if (args.values || args["env-file"]) {
    const values = args["env-file"]
      ? parseEnvironmentFile(readFileSync(path.resolve(args["env-file"]), "utf8"))
      : readJson(args.values)
    const evidence = validateProductionCloudConfig({
      contract,
      environment: args.environment,
      values,
    })
    if (args["check-maps"] === "true") {
      if (values.MAPS_PROVIDER !== "mapbox") throw new Error("Maps authentication preflight requires MAPS_PROVIDER=mapbox")
      await checkMapboxRuntime(values.MAPBOX_ACCESS_TOKEN)
      evidence.checks.push({
        id: "maps-provider-authentication",
        keys: ["MAPBOX_ACCESS_TOKEN"],
        status: "pass",
        acceptanceTest: "maps-provider",
      })
      evidence.checks.sort((left, right) => left.id.localeCompare(right.id))
    }
    writeFileSync(path.resolve(args.output), `${JSON.stringify(evidence, null, 2)}\n`)
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
