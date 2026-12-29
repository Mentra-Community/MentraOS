/**
 * @fileoverview `miniapp_installs`: which miniapp URLs each person's phones have installed
 * (`services/registry/installs.service.ts`).
 *
 * The registry itself is global: one entry per URL, whoever installed it. The Mentra MCP lists a person's tools from
 * the miniapps they have, so Core also keeps, per person, each URL a phone of theirs reported, at install
 * (`/api/client/registry/register`) and at every update check (`/api/client/registry/status`, which lists every
 * installed URL). A row a phone stops reporting expires 30 days after it last did (TTL): an uninstalled miniapp leaves
 * the list within that time.
 */

import {Schema, type InferSchemaType} from "mongoose"
import {registerModel} from "./register-model"

/** How long a URL stays installed after a phone last reported it. */
export const MINIAPP_INSTALL_TTL_SEC = 30 * 24 * 60 * 60

const MiniappInstallSchema = new Schema(
  {
    mentraUserId: {type: String, required: true},
    /** The normalized miniapp URL, the registry entry's key. */
    url: {type: String, required: true},
    lastReportedAt: {type: Date, required: true},
  },
  {collection: "miniapp_installs", versionKey: false},
)

MiniappInstallSchema.index({mentraUserId: 1, url: 1}, {unique: true})
MiniappInstallSchema.index({lastReportedAt: 1}, {expireAfterSeconds: MINIAPP_INSTALL_TTL_SEC})

export type MiniappInstall = InferSchemaType<typeof MiniappInstallSchema>
export const MiniappInstallModel = registerModel("MiniappInstall", MiniappInstallSchema)
