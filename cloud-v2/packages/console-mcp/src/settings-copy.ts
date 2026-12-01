/**
 * `bun run settings copy`: copy one miniapp's workspace settings from a workspace in one environment to a workspace in
 * another (or the same), files included. It reads with the Portal's getter and writes with its setter, shows what
 * changes in the target and writes only after a yes.
 *
 *   bun run settings copy --package com.mentra.documentation --from dev:ws_A --to staging:ws_B
 *
 * Each side authenticates with its environment's workspace key, `MENTRA_<ENV>_WORKSPACE_KEY` (DEV, STAGING, PROD):
 * a key of that workspace with "Can read and change miniapp settings". Keys are never printed. `MENTRA_<ENV>_CORE_URL`
 * replaces an environment's Core.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { CORE_URLS } from "./config";
import { createWorkspaceSettingsClient } from "./http/workspace-settings-client";

type Client = ReturnType<typeof createWorkspaceSettingsClient>;

export interface Side {
  env: string;
  workspaceId: string;
}

export function parseSide(text: string): Side {
  const [env, workspaceId, ...rest] = text.split(":");
  if (!env || !workspaceId || rest.length > 0 || !CORE_URLS[env]) {
    throw new Error(`"${text}" isn't <env>:<workspaceId> with env one of ${Object.keys(CORE_URLS).join(", ")}`);
  }
  return { env, workspaceId };
}

export function clientFor(side: Side, env: Record<string, string | undefined>, fetchImpl: typeof fetch = fetch): Client {
  const name = `MENTRA_${side.env.toUpperCase()}_WORKSPACE_KEY`;
  const workspaceKey = env[name]?.trim();
  if (!workspaceKey) throw new Error(`Set ${name} to a key of ${side.workspaceId} that can read and change miniapp settings.`);
  const coreUrl = (env[`MENTRA_${side.env.toUpperCase()}_CORE_URL`]?.trim() || CORE_URLS[side.env]).replace(/\/+$/, "");
  return createWorkspaceSettingsClient(
    { coreUrl, workspaceKey, workspaceId: side.workspaceId, capabilities: { reports: false, workspaceSettings: true } },
    fetchImpl,
  );
}

/** The workspace's active assignment of the package. */
async function assignmentOf(client: Client, packageName: string, label: string): Promise<{ assignmentId: string; url: string }> {
  const listed = (await client.listAssignments()) as { assignments?: { assignmentId: string; url: string; packageName: string; status: string }[] };
  const found = (listed.assignments ?? []).filter((row) => row.packageName === packageName && row.status === "active");
  if (found.length !== 1) {
    throw new Error(`${label} ${found.length === 0 ? "doesn't assign" : "assigns more than once"} ${packageName}: assign it in the Portal first.`);
  }
  return found[0];
}

/** Every SHA-256 a set of values names: a file value is an object with its `sha256`. */
export function filesIn(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) filesIn(item, found);
  else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.sha256 === "string" && /^[0-9a-f]{64}$/.test(record.sha256)) found.add(record.sha256);
    else for (const item of Object.values(record)) filesIn(item, found);
  }
  return found;
}

/** JSON with keys sorted, so a diff shows what changed rather than what moved. */
function stable(value: unknown): string {
  const sort = (item: unknown): unknown =>
    Array.isArray(item)
      ? item.map(sort)
      : item && typeof item === "object"
        ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, sort((item as Record<string, unknown>)[key])]))
        : item;
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

/** A unified diff of the target's values (before) and the source's (after); empty when they are the same. */
export function diffValues(before: Record<string, unknown>, after: Record<string, unknown>, labels: [string, string]): string {
  const a = stable(before);
  const b = stable(after);
  if (a === b) return "";
  const dir = mkdtempSync(join(tmpdir(), "mentra-settings-"));
  try {
    writeFileSync(join(dir, "before.json"), a);
    writeFileSync(join(dir, "after.json"), b);
    const run = Bun.spawnSync(["diff", "-u", "--label", labels[0], "--label", labels[1], join(dir, "before.json"), join(dir, "after.json")]);
    return run.stdout.toString();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface CopyPlan {
  target: { assignmentId: string; url: string };
  source: { assignmentId: string; url: string };
  values: Record<string, unknown>;
  /** Base64 by SHA-256: the files the values name that the target's settings don't name already. */
  files: Record<string, string>;
  diff: string;
}

export async function planCopy(input: {
  packageName: string;
  from: { side: Side; client: Client };
  to: { side: Side; client: Client };
}): Promise<CopyPlan> {
  const { packageName, from, to } = input;
  const label = (side: Side) => `${side.env}:${side.workspaceId}`;
  const [source, target] = await Promise.all([
    assignmentOf(from.client, packageName, label(from.side)),
    assignmentOf(to.client, packageName, label(to.side)),
  ]);
  const [read, current] = await Promise.all([from.client.getConfiguration(source.assignmentId), to.client.getConfiguration(target.assignmentId)]);
  const values = read.values;
  const present = filesIn(current.values);
  const files: Record<string, string> = {};
  for (const sha256 of filesIn(values)) {
    if (present.has(sha256)) continue;
    const base64 = await from.client.readFile(sha256);
    if (createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex") !== sha256) {
      throw new Error(`${label(from.side)} answered file ${sha256} with other bytes; nothing was written.`);
    }
    files[sha256] = base64;
  }
  return { source, target, values, files, diff: diffValues(current.values, values, [label(to.side), label(from.side)]) };
}

export async function applyCopy(client: Client, plan: CopyPlan) {
  const body = Object.keys(plan.files).length > 0 ? { values: plan.values, files: plan.files } : { values: plan.values };
  return client.setConfiguration(plan.target.assignmentId, body);
}

const USAGE = "bun run settings copy --package <packageName> --from <env>:<workspaceId> --to <env>:<workspaceId>";

async function main(argv: string[]): Promise<number> {
  const { positionals, values: args } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { package: { type: "string" }, from: { type: "string" }, to: { type: "string" } },
  });
  if (positionals[0] !== "copy" || !args.package || !args.from || !args.to) {
    console.error(`Usage: ${USAGE}`);
    return 2;
  }
  const from = parseSide(args.from);
  const to = parseSide(args.to);
  const plan = await planCopy({
    packageName: args.package,
    from: { side: from, client: clientFor(from, process.env) },
    to: { side: to, client: clientFor(to, process.env) },
  });
  console.log(`From ${args.from} (${plan.source.url})\nTo   ${args.to} (${plan.target.url})`);
  if (plan.source.url !== plan.target.url) console.log("The two workspaces assign different URLs: the target's build checks the values when they are saved.");
  if (!plan.diff) {
    console.log(`${args.to} already has these settings; nothing to write.`);
    return 0;
  }
  console.log(`\n${plan.diff}`);
  const count = Object.keys(plan.files).length;
  if (count > 0) console.log(`With ${count} file${count === 1 ? "" : "s"} the target doesn't have yet.`);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await prompt.question(`Replace ${args.package}'s settings in ${args.to} with these? [y/N] `)).trim().toLowerCase();
  prompt.close();
  if (answer !== "y" && answer !== "yes") {
    console.log("Nothing written.");
    return 1;
  }
  const result = await applyCopy(clientFor(to, process.env), plan);
  console.log(result.changed ? `Written: ${args.to} is at revision ${result.revision}.` : "Nothing changed.");
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    },
  );
}
