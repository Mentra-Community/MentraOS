import {useEffect, useRef} from "react"

import {cloudClientService} from "@mentra/engine-host-internal"
import {useAuth} from "@/contexts/AuthContext"
import {companySessionEnd, companySignInUnderway, useDeployment} from "@/services/deployment"
import {useCapsuleStore} from "@/stores/capsule"
import {useNavigationStore} from "@/stores/navigation"
import {companyDeletionUnderway} from "@/utils/auth/companyAccountDeletion"
import {settleFrame} from "@/utils/settleFrame"

/**
 * A company sign-in that can't stay signed in: Core refused to renew it (the company disconnected Mentra), or
 * Microsoft won't renew it without the person. Engine says so (`onSignInEnded`); this signs the person out, as Log
 * Out does, onto a screen that says why. A network failure or Core being down is never this: those are retried.
 */
export function CompanySessionEnded() {
  const {activeDeployment} = useDeployment()
  const {logout} = useAuth()
  const logoutRef = useRef(logout)
  logoutRef.current = logout
  const ending = useRef(false)

  const email = activeDeployment.kind === "consumer" ? activeDeployment.companySignIn?.email : undefined

  useEffect(() => {
    if (!email) return
    return cloudClientService.onSignInEnded(({code}) => {
      // A first exchange refused during sign-in is told by the sign-in screens.
      if (companySignInUnderway() || ending.current) return
      ending.current = true
      const reason = companySessionEnd(code)
      void (async () => {
        // Deleting the account ends its session too, and signs the person out saying so. Only a session that ended for
        // another reason meanwhile is still ours to tell.
        const deletion = companyDeletionUnderway()
        if (deletion && (await deletion.catch(() => false))) {
          ending.current = false
          return
        }
        console.warn(`Company sign-in: the session ended (${code ?? "no code"}, ${reason}); signing out`)
        // As Profile's Log Out does: leave any open miniapp and land on the screen first, then tear the session down
        // under it (OS-1834). Those first steps are best-effort: the person is signed out whatever they come to.
        try {
          await useCapsuleStore.getState().active?.handleRightPress(true)
          await settleFrame()
        } catch (error) {
          console.error("Company sign-in: closing the open miniapp before signing out failed", error)
        }
        try {
          useNavigationStore.getState().replaceAll("/auth/session-ended", {reason, email})
          await settleFrame()
        } catch (error) {
          console.error("Company sign-in: showing why the session ended failed", error)
        }
        try {
          await logoutRef.current()
        } catch (error) {
          console.error("Company sign-in: signing out after the session ended failed", error)
        } finally {
          ending.current = false
        }
      })()
    })
  }, [email])

  return null
}
