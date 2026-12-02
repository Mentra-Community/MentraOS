/**
 * @fileoverview Each person's installed miniapp URLs (`models/miniapp-install.model.ts`), recorded from the phone's
 * registry calls and read by the Mentra MCP to list the tools of the miniapps a person has.
 */

import {createLogger} from "@mentra/cloud-shared"
import {MiniappInstallModel} from "../../models/miniapp-install.model"

const logger = createLogger("core").child({service: "miniapp-installs"})

/** The most URLs one person keeps: the registry status call's own limit. */
export const MAX_INSTALLS_PER_PERSON = 500

/**
 * Record that a phone of this person reported these URLs installed now. Never throws: a failed write is logged and
 * costs only the MCP's view of the person's miniapps until the next report, never the phone's registry call.
 */
export async function recordInstalls(mentraUserId: string, urls: string[], now = new Date()): Promise<void> {
  const unique = [...new Set(urls)].slice(0, MAX_INSTALLS_PER_PERSON)
  if (!mentraUserId || unique.length === 0) return
  try {
    await MiniappInstallModel.bulkWrite(
      unique.map((url) => ({
        updateOne: {filter: {mentraUserId, url}, update: {$set: {lastReportedAt: now}}, upsert: true},
      })),
      {ordered: false},
    )
  } catch (error) {
    logger.warn({mentraUserId, urls: unique.length, error: (error as Error)?.message}, "could not record installed miniapps")
  }
}

/** The URLs this person's phones have installed, the most recently reported first. */
export async function installedUrls(mentraUserId: string): Promise<string[]> {
  const rows = await MiniappInstallModel.find({mentraUserId})
    .select({_id: 0, url: 1, lastReportedAt: 1})
    .limit(MAX_INSTALLS_PER_PERSON)
    .lean<Array<{url: string; lastReportedAt: Date}>>()
  // Sorted here: Azure Cosmos DB for MongoDB refuses a sort no index serves.
  return rows.sort((a, b) => b.lastReportedAt.getTime() - a.lastReportedAt.getTime()).map((row) => row.url)
}

/** Of `urls`, the one these people's phones reported most recently, or null when none did. */
export async function newestInstalledUrl(mentraUserIds: string[], urls: string[]): Promise<string | null> {
  if (mentraUserIds.length === 0 || urls.length === 0) return null
  const rows = await MiniappInstallModel.find({mentraUserId: {$in: mentraUserIds}, url: {$in: urls}})
    .select({_id: 0, url: 1, lastReportedAt: 1})
    .lean<Array<{url: string; lastReportedAt: Date}>>()
  // Sorted here, as above: no index serves this sort.
  rows.sort((a, b) => b.lastReportedAt.getTime() - a.lastReportedAt.getTime())
  return rows[0]?.url ?? null
}
