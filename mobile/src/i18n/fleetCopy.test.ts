import i18n from "i18next"

import en from "./en"
import {translate} from "./translate"

/** Every Fleet string, word for word: the design board (round 2), then the Fleet Phase 11 plan where the board is silent. */
const BOARD = {
  "fleet:invitationTitle": [
    "Ridgeline Field Services invited you to join their workspace",
    {workspace: "Ridgeline Field Services"},
  ],
  "fleet:invitationTerms": ["If you join, they manage your device and can add miniapps to your phone."],
  "fleet:invitationJoin": ["Join"],
  "fleet:invitationDecline": ["Decline"],
  "fleet:invitationTermsKept": [
    "You'll stay in Northwind Labs, which keeps managing this phone. Ridgeline Field Services won't see it while Northwind Labs does.",
    {current: "Northwind Labs", workspace: "Ridgeline Field Services"},
  ],
  "fleet:joinedKept": ["You joined Ridgeline Field Services.", {workspace: "Ridgeline Field Services"}],
  "fleet:canSeeTitle": ["Your workspace can see"],
  "fleet:canSeeGlassesAndPhones": ["Your glasses and phones"],
  "fleet:canSeeMiniapps": ["Miniapps you use"],
  "fleet:cantSeeTitle": ["Your workspace can't see"],
  "fleet:cantSeePhotosAndVideos": ["Your photos and videos"],
  "fleet:cantSeeSpeech": ["What you say and hear"],
  "fleet:cantSeePasswords": ["Your passwords"],
  "fleet:leaveConfirmTitle": ["Leave Ridgeline Field Services?", {workspace: "Ridgeline Field Services"}],
  "fleet:leaveConfirmMiniapps": ["These miniapps come off this phone:"],
  "fleet:leaveConfirmNoMiniapps": ["No miniapps come off this phone."],
  "fleet:leaveConfirmMessage": ["Its miniapps come off this phone."],
  "fleet:leaveConfirmKeepsOut": [
    "You'll lose access to Ridgeline Field Services, and signing in won't add you back. An admin has to invite you.",
    {workspace: "Ridgeline Field Services"},
  ],
  "fleet:leftWorkspace": [
    "You left Ridgeline Field Services. Ask an admin to invite you back.",
    {workspace: "Ridgeline Field Services"},
  ],
  "fleet:leaveConfirmLeave": ["Leave"],
  "fleet:leaveConfirmCancel": ["Cancel"],
  "fleet:noticeTitle": [
    "You've now joined the Ridgeline Field Services workspace",
    {workspace: "Ridgeline Field Services"},
  ],
  "fleet:noticeBody": [
    "By joining the Ridgeline Field Services workspace, you agree to let them manage your device.",
    {workspace: "Ridgeline Field Services"},
  ],
  "fleet:noticeOk": ["OK"],
  "fleet:managementTitle": ["Mentra Fleet Management"],
  "fleet:managementSubtitle": ["Managed by your workspace's admins"],
  "fleet:settingsGroup": ["Workspace"],
  "fleet:pageTitle": ["Workspace"],
  "fleet:leaveWorkspace": ["Leave workspace"],
  "fleet:roleMember": ["Member"],
  "fleet:lastOwner": [
    "You're this workspace's only Owner. Hand over ownership or delete the workspace in Mentra Portal first.",
  ],
  "fleet:somethingWentWrong": ["Something went wrong. Try again."],
  "fleet:leaveNotAllowed": ["This workspace's Owners don't let members leave. Ask an Owner."],
  "fleet:joinNotAllowed": ["A workspace you're in doesn't let its members join other workspaces."],
  "fleet:updatePromptTitle": ["Update Notes?", {name: "Notes"}],
  "fleet:updatePromptMessage": ["Notes will restart.", {name: "Notes"}],
  "fleet:updatePromptNotNow": ["Not now"],
  "fleet:updatePromptUpdate": ["Update"],
  "fleet:updateFailed": ["Couldn't update Notes. You're still on version 1.4.0.", {name: "Notes", version: "1.4.0"}],
  "fleet:accessRevoked": ["You no longer have access to Notes.", {name: "Notes"}],
  "fleet:removedFrom": [
    "You were removed from Ridgeline Field Services. Ask an admin to invite you back.",
    {workspace: "Ridgeline Field Services"},
  ],
} as const

describe("Fleet copy", () => {
  beforeAll(async () => {
    await i18n.init({lng: "en", resources: {en: en as never}, interpolation: {escapeValue: false}})
  })

  it.each(Object.entries(BOARD))("%s is verbatim", (key, [expected, options]) => {
    expect(translate(key as never, options as never)).toBe(expected)
  })
})
