/**
 * The Fleet sheets: the workspace invitation, the leave confirm and the Fleet notice. They are the Mentra App's standard alert sheet (`showAlert`), never a native alert, and show one at
 * a time through its queue.
 *
 * Invitations are fetched at startup and each time the app returns to the foreground. The sheets wait for
 * the alert host (`waitForAlertHost`) so a cold start never falls back on a system alert.
 *
 * Words are verbatim from the Fleet design board (round 2); `UPDATE-2026-10-20.md` overrides older drawings.
 * Swiping the invitation away, its backdrop or Android back leave it for later: it shows again at the next app start,
 * and only Decline declines it. A sheet with only OK cannot be swiped.
 *
 * A person may belong to several workspaces, so joining never asks them to leave the one they are in. The phone is
 * managed by one workspace: the one `mine` answers. When that is a real workspace, it keeps managing the phone after
 * the join, and the invitation says so; when it is the person's own automatic workspace (or there is none), the
 * workspace joined manages the phone, and the Fleet notice follows. Only an older Core still refuses a join while the
 * person is in a workspace (`already_in_workspace`): the leave confirm then comes first, as before.
 */
import {
  fleetMiniappsLeavingWith,
  getFleetManagementState,
  type LeavingMiniapp,
  onFleetManagementStateChanged,
} from "@mentra/engine-host-internal"
import {useEffect} from "react"
import {AppState, View} from "react-native"
import {createMMKV, type MMKV} from "react-native-mmkv"
import Toast from "react-native-toast-message"

import {Icon, Text} from "@/components/ignite"
import {dismissAlert, NO_ANSWER, showAlert, waitForAlertHost} from "@/contexts/ModalContext"
import {useAuth} from "@/contexts/AuthContext"
import {useAppTheme} from "@/contexts/ThemeContext"
import {translate} from "@/i18n/translate"
import {type FleetManagementState} from "@/services/fleet/fleetManagement"
import {useMyWorkspaceStore} from "@/services/fleet/myWorkspace"
import {
  getWorkspaceApi,
  type InvitationPreview,
  type MyWorkspace,
  onWorkspaceApiReady,
  WORKSPACE_ERROR,
  workspaceErrorCode,
} from "@/services/fleet/workspaceApi"

/**
 * Per account, the workspace whose Fleet notice was last shown. It is forgotten when Fleet answers that the account is
 * unmanaged, so a rejoin (the same workspace included) shows it again. Logout clears the default storage, so it lives
 * in an instance of its own: signing out and in again never shows the notice again.
 */
export const NOTICE_STORE_ID = "mentra-fleet-notice"
let noticeStore: MMKV | undefined
const notices = (): MMKV => (noticeStore ??= createMMKV({id: NOTICE_STORE_ID}))

/** `setTimeout` takes at most 2^31 - 1 ms. */
const MAX_TIMER_MS = 2_147_483_647

// ---- Pieces the sheets and the workspace page share ------------------------------------------------------

/** The workspace's initial on a tile, as the board draws it. */
export function WorkspaceTile({name, size = 56}: {name: string; size?: number}) {
  return (
    <View
      className="items-center justify-center rounded-2xl bg-primary-foreground"
      style={{width: size, height: size}}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      testID="fleet.workspaceTile">
      <Text
        text={name.trim().charAt(0).toUpperCase()}
        weight="semibold"
        className="text-2xl text-secondary-foreground"
      />
    </View>
  )
}

function SeeRow({text, allowed}: {text: string; allowed: boolean}) {
  const {theme} = useAppTheme()
  return (
    <View className="flex-row items-center gap-3 py-1.5">
      <View className="h-7 w-7 items-center justify-center rounded-full bg-primary-foreground">
        <Icon
          name={allowed ? "check" : "x"}
          size={18}
          color={allowed ? theme.colors.success : theme.colors.muted_foreground}
        />
      </View>
      <Text text={text} className="flex-1 text-[15px] text-secondary-foreground" />
    </View>
  )
}

/** What the workspace can and can't see: the same two lists on the invitation and on the workspace page. */
export function SeeLists() {
  return (
    <View className="gap-4" testID="fleet.seeLists">
      <View>
        <Text
          text={translate("fleet:canSeeTitle")}
          weight="semibold"
          accessibilityRole="header"
          className="mb-1 text-[15px] text-secondary-foreground"
        />
        <SeeRow allowed text={translate("fleet:canSeeGlassesAndPhones")} />
        <SeeRow allowed text={translate("fleet:canSeeMiniapps")} />
      </View>
      <View>
        <Text
          text={translate("fleet:cantSeeTitle")}
          weight="semibold"
          accessibilityRole="header"
          className="mb-1 text-[15px] text-secondary-foreground"
        />
        <SeeRow allowed={false} text={translate("fleet:cantSeePhotosAndVideos")} />
        <SeeRow allowed={false} text={translate("fleet:cantSeeSpeech")} />
        <SeeRow allowed={false} text={translate("fleet:cantSeePasswords")} />
      </View>
    </View>
  )
}

/** "Mentra Fleet Management · Managed by your workspace's admins". */
export function ManagementLine() {
  const {theme} = useAppTheme()
  return (
    <View
      className="flex-row items-center gap-3 rounded-2xl bg-primary-foreground px-4 py-3"
      testID="fleet.managementLine">
      <Icon name="shield-check" size={22} color={theme.colors.secondary_foreground} />
      <View className="flex-1">
        <Text
          text={translate("fleet:managementTitle")}
          weight="semibold"
          className="text-[15px] text-secondary-foreground"
        />
        <Text text={translate("fleet:managementSubtitle")} className="text-xs text-muted-foreground" />
      </View>
    </View>
  )
}

/** The role under the workspace's name. */
export function roleLabel(role: MyWorkspace["role"]): string {
  switch (role) {
    case "owner":
      return translate("fleet:roleOwner")
    case "admin":
      return translate("fleet:roleAdmin")
    case "developer":
      return translate("fleet:roleDeveloper")
    default:
      return translate("fleet:roleMember")
  }
}

// ---- Sheets ----------------------------------------------------------------------------------------------

/** Shows a sheet once the alert host is mounted. Never a system alert. */
async function present(request: Parameters<typeof showAlert>[0]): Promise<number> {
  await waitForAlertHost()
  return showAlert(request)
}

/** The miniapps the leave takes off this phone, one name per line under the confirm's message. */
function LeavingMiniapps({miniapps}: {miniapps: LeavingMiniapp[]}) {
  return (
    <View className="gap-1.5" testID="fleet.leavingMiniapps">
      {miniapps.map((miniapp) => (
        <Text
          key={miniapp.packageName}
          text={miniapp.name}
          weight="semibold"
          className="text-center text-[15px] text-secondary-foreground"
        />
      ))}
    </View>
  )
}

/** What leaving `workspaceId` takes off this phone, or null when the phone could not read what is installed. */
function leavingMiniapps(workspaceId: string): LeavingMiniapp[] | null {
  try {
    return fleetMiniappsLeavingWith(workspaceId)
  } catch (error) {
    console.warn("Fleet: could not list the miniapps a leave removes", error)
    return null
  }
}

/**
 * "Leave <workspace>?", naming the miniapps the workspace installed on this phone, which come off it (or saying that
 * none do). Someone their company sign-in added is told first that leaving lasts until they're invited back. Resolves
 * true when the person confirms.
 */
export async function presentLeaveConfirm(
  workspace: Pick<MyWorkspace, "workspaceId" | "name" | "leavingKeepsOut">,
): Promise<boolean> {
  const miniapps = leavingMiniapps(workspace.workspaceId)
  const comesOff = translate(
    miniapps === null
      ? "fleet:leaveConfirmMessage"
      : miniapps.length > 0
        ? "fleet:leaveConfirmMiniapps"
        : "fleet:leaveConfirmNoMiniapps",
  )
  const answer = await present({
    title: translate("fleet:leaveConfirmTitle", {workspace: workspace.name}),
    message: workspace.leavingKeepsOut
      ? `${translate("fleet:leaveConfirmKeepsOut", {workspace: workspace.name})}\n\n${comesOff}`
      : comesOff,
    buttons: [
      {text: translate("fleet:leaveConfirmCancel"), style: "cancel"},
      {text: translate("fleet:leaveConfirmLeave"), style: "destructive"},
    ],
    options: {
      ...(miniapps && miniapps.length > 0 ? {content: <LeavingMiniapps miniapps={miniapps} />} : {}),
      allowDismiss: true,
    },
  })
  return answer === 1
}

/** The last Owner cannot leave from the phone. The copy is the whole sheet, so it is the title. */
async function presentLastOwner(): Promise<void> {
  await present({
    title: translate("fleet:lastOwner"),
    buttons: [{text: translate("fleet:noticeOk")}],
    options: {allowDismiss: false},
  })
}

/** The Fleet notice: a confirmation with OK only. It cannot be swiped, tapped away or backed out of. */
export async function presentNotice(workspaceName: string): Promise<void> {
  await present({
    title: translate("fleet:noticeTitle", {workspace: workspaceName}),
    message: translate("fleet:noticeBody", {workspace: workspaceName}),
    buttons: [{text: translate("fleet:noticeOk")}],
    options: {icon: <WorkspaceTile name={workspaceName} />, content: <ManagementLine />, allowDismiss: false},
  })
}

const DECLINE = 0

/**
 * The workspace that keeps managing the phone if the person joins another: the one they are in, unless it is their
 * own automatic workspace, which gives way to the workspace joined. Null when the workspace joined will manage it.
 */
export function keepsManaging(current: MyWorkspace | null): MyWorkspace | null {
  return current !== null && current.automatic !== true ? current : null
}

/**
 * The invitation, with Join as the main action. When the workspace joined will manage the phone, it says what that
 * means and what the workspace can and can't see; when another workspace keeps managing the phone, it says that
 * instead. A swipe, the backdrop or Android back close it with no answer, for later.
 */
function presentInvitation(invitation: InvitationPreview, current: MyWorkspace | null): Promise<number> {
  const keeper = keepsManaging(current)
  return present({
    title: translate("fleet:invitationTitle", {workspace: invitation.workspaceName}),
    message: keeper
      ? translate("fleet:invitationTermsKept", {current: keeper.name, workspace: invitation.workspaceName})
      : translate("fleet:invitationTerms"),
    buttons: [{text: translate("fleet:invitationDecline"), style: "cancel"}, {text: translate("fleet:invitationJoin")}],
    options: {
      icon: <WorkspaceTile name={invitation.workspaceName} />,
      ...(keeper ? {} : {content: <SeeLists />}),
      allowDismiss: true,
      dismissWithoutAnswer: true,
    },
  })
}

// ---- Flow ------------------------------------------------------------------------------------------------

function toast(key: "fleet:invitationExpired" | "fleet:joinNotAllowed" | "fleet:somethingWentWrong"): void {
  Toast.show({type: "error", text1: translate(key)})
}

/** A join that leaves the phone with the workspace it had: no Fleet notice comes, so this says the join worked. */
function toastJoined(workspaceName: string): void {
  Toast.show({type: "success", text1: translate("fleet:joinedKept", {workspace: workspaceName})})
}

/** Asks Fleet for the desired state now. A failure is not the sheets' to report: the next ack catches up. */
function refreshDesiredStateNow(): void {
  try {
    void getWorkspaceApi()
      .refreshDesiredState()
      .catch((error) => console.warn("Fleet: desired-state fetch failed", error))
  } catch (error) {
    console.warn("Fleet: desired-state fetch failed", error)
  }
}

/** Notices on screen or waiting, by workspace: a change heard twice never queues the notice twice. */
const noticePending = new Set<string>()

/**
 * The Fleet notice follows what Fleet says. It shows on the account's first move to `managed` for a workspace whose
 * notice it has not been shown, and never while the state is `unknown` or `unmanaged`. It is marked shown first, so a
 * restart or another sign-in never shows it again. An `unmanaged` answer forgets it, so the next join shows it again.
 */
export async function showNoticeForFleetState(
  accountId: string,
  state: FleetManagementState = getFleetManagementState(),
): Promise<void> {
  if (state.status === "unmanaged") {
    notices().remove(accountId)
    return
  }
  if (state.status !== "managed") return
  if (notices().getString(accountId) === state.workspaceId || noticePending.has(state.workspaceId)) return
  noticePending.add(state.workspaceId)
  try {
    notices().set(accountId, state.workspaceId)
    await presentNotice(state.workspaceName)
  } finally {
    noticePending.delete(state.workspaceId)
  }
}

/**
 * The person left `workspace`. Settings says so at once when their company sign-in won't add them back, as Core's next
 * answer does. Fleet's `unmanaged` answer, fetched at once, lets the notice show again.
 */
function leftWorkspace(workspace: MyWorkspace): void {
  const {workspaceId, name, leavingKeepsOut} = workspace
  useMyWorkspaceStore.getState().set(null, leavingKeepsOut ? {workspaceId, name, left: true} : null)
  refreshDesiredStateNow()
}

/** How a leave through its confirm sheet ended. */
export type LeaveOutcome = "left" | "cancelled" | "last_owner" | "not_allowed" | "failed"

/**
 * Leaves the current workspace: the confirm sheet, then Core, then at once Fleet's desired state. The caller
 * words `last_owner` (the only Owner cannot leave from the phone) and `not_allowed` (the workspace's Owners don't
 * let members leave); a failure has already been toasted.
 */
export async function leaveWithConfirm(current: MyWorkspace): Promise<LeaveOutcome> {
  if (!(await presentLeaveConfirm(current))) return "cancelled"
  try {
    // The workspace the sheet named, not whatever the store holds once the person answers.
    await getWorkspaceApi().leave(current.workspaceId)
  } catch (error) {
    const code = workspaceErrorCode(error)
    if (code === WORKSPACE_ERROR.lastOwner) return "last_owner"
    if (code === WORKSPACE_ERROR.leaveNotAllowed) return "not_allowed"
    toast("fleet:somethingWentWrong")
    return "failed"
  }
  leftWorkspace(current)
  return "left"
}

/**
 * One invitation, start to finish: ask, then join or decline. The sheet shows again after a refusal that the person
 * can retry (a failed call; against an older Core, a cancelled leave).
 */
async function handleInvitation(invitation: InvitationPreview): Promise<void> {
  const api = getWorkspaceApi()
  const expiresIn = () => new Date(invitation.expiresAt).getTime() - Date.now()
  let expired = false

  for (;;) {
    const current = useMyWorkspaceStore.getState().workspace
    if (current?.workspaceId === invitation.workspaceId) return
    if (expired || expiresIn() <= 0) {
      if (expired) toast("fleet:invitationExpired")
      return
    }

    // An invitation that runs out while its sheet is open closes with a toast.
    const wait = expiresIn()
    const timer =
      wait <= MAX_TIMER_MS
        ? setTimeout(() => {
            expired = true
            dismissAlert(translate("fleet:invitationTitle", {workspace: invitation.workspaceName}))
          }, wait)
        : undefined
    let answer: number
    try {
      answer = await presentInvitation(invitation, current)
    } finally {
      clearTimeout(timer)
    }

    if (expired) {
      toast("fleet:invitationExpired")
      return
    }
    if (answer === NO_ANSWER) {
      putOff.add(invitation.invitationId)
      return
    }

    if (answer === DECLINE) {
      try {
        await api.decline(invitation.invitationId)
      } catch (error) {
        const code = workspaceErrorCode(error)
        toast(
          code === WORKSPACE_ERROR.invitationExpired || code === WORKSPACE_ERROR.invitationNotFound
            ? "fleet:invitationExpired"
            : "fleet:somethingWentWrong",
        )
      }
      return
    }

    try {
      // What `mine` answers once joined: the workspace that manages the phone now.
      const managing = await api.accept(invitation.invitationId)
      useMyWorkspaceStore.getState().set(managing)
      // The notice follows Fleet's answer: it shows when the phone first hears `managed` for the workspace joined.
      refreshDesiredStateNow()
      if (managing.workspaceId !== invitation.workspaceId) toastJoined(invitation.workspaceName)
      return
    } catch (error) {
      const code = workspaceErrorCode(error)
      if (code === WORKSPACE_ERROR.invitationExpired || code === WORKSPACE_ERROR.invitationNotFound) {
        toast("fleet:invitationExpired")
        return
      }
      if (code === WORKSPACE_ERROR.joinNotAllowed) {
        // A workspace the person is in doesn't let its members join others. Core stops offering the invitation.
        toast("fleet:joinNotAllowed")
        return
      }
      if (code === WORKSPACE_ERROR.alreadyInWorkspace) {
        // An older Core allows one workspace: leave the current one first, then the sheet offers Join again.
        const mine = await getWorkspaceApi()
          .mine()
          .then((answer) => answer.workspace)
          .catch(() => null)
        if (mine) {
          useMyWorkspaceStore.getState().set(mine)
          if ((await leaveWithConfirm(mine)) === "last_owner") await presentLastOwner()
        }
        continue
      }
      toast("fleet:somethingWentWrong")
    }
  }
}

/** Invitations the person closed without answering: they show again at the next app start, or another sign-in. */
const putOff = new Set<string>()

/** Shows the invitations put off again: a sign-out, and tests. */
export function forgetPutOffInvitations(): void {
  putOff.clear()
}

/** One look at Core: the person's workspace, then each invitation. */
async function pass(): Promise<void> {
  const api = getWorkspaceApi()
  const [mine, invitations] = await Promise.allSettled([api.mine(), api.invitations()])

  // A read dropped for another account is stale: without the person's workspace an invitation would offer a
  // plain Join. Look again as the account signed in now.
  const sessionChanged = (result: PromiseSettledResult<unknown>) =>
    result.status === "rejected" && workspaceErrorCode(result.reason) === WORKSPACE_ERROR.sessionChanged
  if (sessionChanged(mine) || sessionChanged(invitations)) {
    // A few looks at once cover a sign-in that lands mid-read. A session that keeps changing under the reads waits
    // for the next trigger (foreground, the workspace client answering, another sign-in) instead of a tight loop.
    if (sessionRetries < MAX_SESSION_RETRIES) {
      sessionRetries++
      again = true
    } else {
      console.warn("Fleet: the session kept changing under the workspace reads; looking again on the next trigger")
    }
    return
  }
  sessionRetries = 0

  if (mine.status === "fulfilled") {
    useMyWorkspaceStore.getState().set(mine.value.workspace, mine.value.removedFrom)
  } else {
    console.warn("Fleet: could not read the workspace", mine.reason)
  }

  if (invitations.status === "rejected") {
    console.warn("Fleet: could not read invitations", invitations.reason)
    return
  }
  for (const invitation of invitations.value) {
    if (!putOff.has(invitation.invitationId)) await handleInvitation(invitation)
  }
}

let running: Promise<void> | null = null
let again = false
/** Looks run again at once for a read dropped for a session change, since the last look that was not. */
let sessionRetries = 0
const MAX_SESSION_RETRIES = 2

/**
 * Looks for the notice and invitations to show, and shows them one at a time. Calls made while sheets are
 * up are folded into one more look afterwards, so foreground events never stack duplicate sheets.
 */
export function runFleetSheets(): Promise<void> {
  if (running) {
    again = true
    return running
  }
  sessionRetries = 0
  running = (async () => {
    try {
      do {
        again = false
        try {
          await pass()
        } catch (error) {
          console.warn("Fleet: sheets failed", error)
        }
      } while (again)
    } finally {
      running = null
    }
  })()
  return running
}

/**
 * Runs the Fleet sheets at startup, on foreground and once the workspace client answers for the signed-in
 * account, and the notice on
 * Fleet's answers, while someone is signed in.
 */
export function FleetSheets() {
  const {user} = useAuth()
  const userId = user?.id

  useEffect(() => {
    if (!userId) {
      useMyWorkspaceStore.getState().reset()
      forgetPutOffInvitations()
      return
    }
    void runFleetSheets()
    void showNoticeForFleetState(userId)
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void runFleetSheets()
    })
    const unready = onWorkspaceApiReady(() => void runFleetSheets())
    const unsubscribe = onFleetManagementStateChanged((state) => void showNoticeForFleetState(userId, state))
    return () => {
      subscription.remove()
      unready()
      unsubscribe()
    }
  }, [userId])

  return null
}
