/**
 * @fileoverview Collects what Core logs while a test runs: every pino logger in the process writes through one
 * prototype method, which this replaces until `restore`.
 */

import pino from "../../packages/shared/node_modules/pino"

export interface LogLine {
  msg: string
  [field: string]: unknown
}

export function captureLogs(): {lines: LogLine[]; named(msg: string): LogLine[]; clear(): void; restore(): void} {
  const proto = Object.getPrototypeOf(pino({enabled: false})) as Record<symbol, unknown>
  const write = pino.symbols.writeSym as unknown as symbol
  let owner: Record<symbol, unknown> = proto
  while (!Object.hasOwn(owner, write)) owner = Object.getPrototypeOf(owner)
  const original = owner[write]
  const lines: LogLine[] = []
  owner[write] = (fields: unknown, msg?: string) => {
    lines.push({...(typeof fields === "object" ? fields : {}), msg: msg ?? String(fields)})
  }
  return {
    lines,
    named: msg => lines.filter(line => line.msg === msg),
    clear: () => void lines.splice(0),
    restore: () => {
      owner[write] = original
    },
  }
}
