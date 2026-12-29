/**
 * @fileoverview `mcp_clients`: AI clients (Claude, ChatGPT, Copilot, an agent on someone's computer) registered with
 * Core's sign-in server to reach the Mentra MCP (`services/oidc/mcp-clients.service.ts`).
 *
 * They register themselves (OAuth dynamic client registration), so anyone can create one: a client is only a name and
 * where to send a person back. It reaches nothing until a person consents to it, and its tokens are good for the
 * Mentra MCP alone. A client nobody consented to expires a day after it registered; each consent keeps it for 60 days
 * more (TTL on `expiresAt`).
 */

import {Schema, type InferSchemaType} from "mongoose"
import {registerModel} from "./register-model"

const McpClientSchema = new Schema(
  {
    /** Allocated by Core: `mcp_<ulid>`. */
    clientId: {type: String, required: true, unique: true},
    /** The name the client gave itself: the consent screen shows it beside where it sends the person back. */
    name: {type: String, required: true},
    /** Matched exactly. HTTPS, or a loopback HTTP address for an agent on the person's computer. */
    redirectUris: {type: [String], required: true},
    createdAt: {type: Date, required: true},
    expiresAt: {type: Date, required: true},
  },
  {collection: "mcp_clients", versionKey: false},
)

McpClientSchema.index({expiresAt: 1}, {expireAfterSeconds: 0})

export type McpClient = InferSchemaType<typeof McpClientSchema>
export const McpClientModel = registerModel("McpClient", McpClientSchema)
