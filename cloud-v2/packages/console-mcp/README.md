# @mentra/console-mcp

MCP server for **MentraOS Cloud V2 report triage** and **workspace miniapp settings**. Exposes the admin reports API (bug reports, feedback, automatic reports filed from the Mentra App) and a workspace's managed miniapps and their settings (what Mentra Portal's Miniapps page edits) to Cursor, Claude Code and other MCP clients.

This replaces the incident tools of the legacy server at `cloud/packages/console-mcp`, which targeted the V1 `/api/agent/incidents` API (`X-Agent-Key`). The `cloud/` tree is frozen; V1 incidents are superseded by Cloud V2 reports. The legacy server's V1 app/org/admin tools remain there until `cloud/` is removed.

## Prerequisites

- [Bun](https://bun.sh) 1.3+
- An operator key or admin bearer token (see below)
- A core deployment that serves `/api/admin/reports` (the admin report triage API)

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `MENTRA_ADMIN_TOKEN` | Yes (for report tools) | Bearer token for the admin API: an operator key with the incident read scope (`organization.incidents.read`): a `mak_...` key created in the admin portal under **Operator keys**, or an `msk_...` admin key whose `api-key@<keyId>.local` address is on `CLOUD_CORE_ADMIN_EMAILS` |
| `MENTRA_WORKSPACE_KEY` | Yes (for workspace settings tools) | A workspace key (`msk_...`) created in Mentra Portal under **Integrations → Keys** by a workspace Admin or Owner: **Read** to read miniapp settings, **Write** too to change them |
| `MENTRA_WORKSPACE_ID` | Yes (for workspace settings tools) | The ID of the workspace the key belongs to (`ws_...`, in the Portal's URL) |
| `MENTRA_CORE_URL` | No | Core API base URL; overrides `MENTRA_ENV`. Local dev: `http://localhost:3000` |
| `MENTRA_ENV` | No | `prod` (default) \| `staging` \| `dev` — picks the matching core deployment |

Core hosts: prod `https://core.mentraglass.com`, staging `https://core.staging.us-west-2.mentraglass.com`, dev `https://core.dev.us-west-2.mentraglass.com`.

**Note:** An operator key belongs to one Core deployment (organization) — a key created on prod will not authenticate against staging or dev. Match the key to `MENTRA_ENV`/`MENTRA_CORE_URL`. Workspace credentials (`msk_...`) carry no organization capability, so the report routes refuse them. A key works only while the Organization Admin who created it remains one, so create a key for a shared or long-lived MCP config from an admin who will stay.

A workspace key acts as the member who created it: it can do what its Read or Write allows and the creator's current role still holds (an Admin or Owner reads and changes miniapp settings; a Developer's key cannot), in its own workspace only, and Fleet records changes under the creator's name. Demote or remove the creator and the key loses that reach. Like operator keys, it belongs to one deployment.

Only tools whose credentials are configured are registered, plus `console_auth_status` (never prints secrets).

## Cursor configuration

Add to `~/.cursor/mcp.json` or project `.cursor/mcp.json`.

**Recommended:** use `scripts/run-mcp.sh`. It resolves Bun when Cursor spawns MCP with a minimal `PATH`, and can load `MENTRA_*` exports from `~/.zshrc` (without sourcing the whole file, which would break stdio JSON-RPC).

```json
{
  "mcpServers": {
    "mentra-console": {
      "command": "/absolute/path/to/MentraOS/cloud-v2/packages/console-mcp/scripts/run-mcp.sh",
      "args": []
    }
  }
}
```

Or pass credentials explicitly in `env`:

```json
{
  "mcpServers": {
    "mentra-console": {
      "command": "/absolute/path/to/MentraOS/cloud-v2/packages/console-mcp/scripts/run-mcp.sh",
      "args": [],
      "env": {
        "MENTRA_ENV": "prod",
        "MENTRA_ADMIN_TOKEN": "mak_..."
      }
    }
  }
}
```

Restart Cursor after changing MCP config, then ask the agent to call `console_auth_status` (add `verify: true` to confirm the token against `/api/admin/me`).

### Troubleshooting

| Symptom | Fix |
|---------|-----|
| MCP server **errored** / `bun: not found` | Use `run-mcp.sh` (not bare `bun`), or set `"env": { "BUN": "/Users/you/.bun/bin/bun" }` |
| Only `console_auth_status` registered | Set `MENTRA_ADMIN_TOKEN`, or `MENTRA_WORKSPACE_KEY` and `MENTRA_WORKSPACE_ID` |
| 403 on a workspace settings tool | The key's creator is not an Admin or Owner (any more), a change was attempted with a Read key (create one with Write), or the key belongs to another workspace than `MENTRA_WORKSPACE_ID` |
| 401 unauthorized | Token rejected — check the key isn't revoked or expired, was created on the Core deployment you are calling, and that its creator is still an Organization Admin |
| 403 forbidden | Token is valid but lacks the required organization capability — create the operator key with the incident read scope |
| 404 on every report | Wrong id — or this core deployment doesn't serve the admin reports API yet |

## Run locally

```bash
cd cloud-v2/packages/console-mcp
export MENTRA_ADMIN_TOKEN=mak_...
bun run start
```

## Tools

- `report_list` — recent reports with artifact counts, newest first; filters: `kind` (bug/feedback/automatic), `status` (collecting/ready/closed), `limit`, `before` (ISO timestamp, for paging), `userId` (client-side); `full: true` for complete list summaries. Use `report_get` for context and artifact metadata.
- `report_get` — one report by full `rep_...` id or short prefix: report document, diagnostic context (`includeContext: false` to omit), and artifact/asset metadata
- `report_get_logs` — merged log bundles across the report's `logs` artifacts (bounded output, default 200 lines; `source`, `level`, `grep`, `limit`, `json` filters)
- `report_get_artifact` — one artifact payload by `art_...` id: screenshots inline as images, JSON/text inline as text, binaries/oversized payloads as a ready-to-run `curl` command
- `workspace_miniapps_list` — the workspace's managed miniapps with their assignment ids
- `workspace_miniapp_settings_get` — one miniapp's declared workspace settings and the values saved now; it adds `formTemplateSchema`, the form template format, when the miniapp declares a `form` setting
- `workspace_miniapp_settings_set` — change values (merged into the saved ones; `null` clears a key; `replace: true` replaces all), and attach files from local paths (`files: {key: "/path/to/file"}`), sent base64 as the Portal sends them; `attach: ["/path"]` sends the bytes of files a value names elsewhere, such as a form template's source document
- `workspace_miniapp_form_process` — Process for a `form` setting (`key`, and `field` and `item` for a list's): the miniapp's backend reads the source document (a new local `document`, or the saved one) with the instructions into a template, answered whole and saved by nothing. A document the backend prepared to fill instead (a flat PDF made fillable) is the answer's `file`, with a local copy at `documentPath` to attach. "Make the VIN required" is get, edit, set; a new document is process, then set with it in `attach`
- `console_auth_status` — host + capability status; `verify: true` calls `/api/admin/me`

Report ids look like `rep_01ARZ...` (ULID) and appear in reports Slack notifications and the admin console. Short prefixes are resolved against the most recent ~600 reports.

## Copying settings between workspaces

Not an MCP tool: a command that copies one miniapp's workspace settings, files included, from a workspace in one environment to a workspace in another, and asks before writing.

```bash
bun run settings copy --package com.mentra.documentation --from dev:ws_A --to staging:ws_B
```

It shows the target's values as a diff against the source's and, on `y`, replaces them. Each side uses its environment's key: `MENTRA_DEV_WORKSPACE_KEY`, `MENTRA_STAGING_WORKSPACE_KEY` or `MENTRA_PROD_WORKSPACE_KEY`, a key of that workspace with **Can read and change miniapp settings** (`MENTRA_<ENV>_CORE_URL` replaces that environment's Core). Both workspaces must assign the miniapp already.

## Resources and prompts

- Resources: `mentra://reports/recent`, `mentra://reports/{reportId}/summary`
- Prompt: `debug-report`

## Tests

**Unit tests** (no API):

```bash
cd cloud-v2/packages/console-mcp
bun test
```

**Integration smoke test** (hits a live core; needs credentials):

```bash
cd cloud-v2/packages/console-mcp
export MENTRA_ADMIN_TOKEN=mak_...
export MENTRA_ENV=dev            # or MENTRA_CORE_URL=http://localhost:3000
bun run smoke
```

**Manual stdio check** (optional):

```bash
cd cloud-v2/packages/console-mcp
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"console_auth_status","arguments":{}}}' \
  | bash scripts/run-mcp.sh
```

The last JSON line should be a `console_auth_status` result with `coreUrl` and `capabilities`.
