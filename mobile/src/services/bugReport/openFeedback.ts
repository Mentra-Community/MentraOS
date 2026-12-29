import {engine} from "@mentra/engine"

import {setOfflineLaunchParams} from "@/components/miniapp/hostedRouteParams"
import {feedbackPackageName, shouldHideMiniapp} from "@/constants/miniapps"
import {openInstalledMiniapp} from "@/services/miniapps/miniappInstallFlow"
import {useNavigationStore} from "@/stores/navigation"

/** The feedback form's screen, the Feedback miniapp's only one. */
export const FEEDBACK_ROUTE = "/miniapps/settings/feedback"

/** Where the feedback form was opened from, which its report records. */
export interface FeedbackOpening {
  triggerSource: string
  triggerReason?: string
  sourceRoute?: string
  sourceAppletPackageName?: string
  sourceAppletName?: string
}

/**
 * Opens the Feedback miniapp, its form knowing where it was opened from. A build that leaves Feedback out of its
 * miniapps (China's) opens the form as a screen of the app instead.
 */
export async function openFeedback(opening: FeedbackOpening): Promise<void> {
  const params = Object.fromEntries(Object.entries(opening).filter(([, value]) => value !== undefined))
  const listed = engine.miniapps.list().some((app) => app.packageName === feedbackPackageName)
  if (!listed || shouldHideMiniapp(feedbackPackageName)) {
    useNavigationStore.getState().push(FEEDBACK_ROUTE, params)
    return
  }
  setOfflineLaunchParams(feedbackPackageName, params)
  if (!(await openInstalledMiniapp(feedbackPackageName))) setOfflineLaunchParams(feedbackPackageName, null)
}
