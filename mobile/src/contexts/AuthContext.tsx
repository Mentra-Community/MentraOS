import * as Sentry from "@sentry/react-native"
import {FC, createContext, useContext, useEffect, useMemo, useState} from "react"

import {SETTINGS, useSetting} from "@mentra/engine"
import {cloudClientService} from "@mentra/engine-host-internal"
import {
  companySignInProvider,
  type DeploymentAuthProvider,
  type DeploymentAuthSession,
  microsoftSignInProvider,
  microsoftUserId,
  providerCleanupSettled,
  queueProviderCleanup,
  signInWithCompanyAccount,
  useDeployment,
} from "@/services/deployment"
import {clearDeploymentDebugOverrides} from "@/services/deployment/debugOverrides"
import {openAccountSettings, settleSignedOutAccountSettings} from "@/services/accountSettings"
import mantle from "@/services/MantleManager"
import {LogoutUtils} from "@/utils/LogoutUtils"
import {hasStoredAccountSession} from "@/utils/auth/accountCredentials"
import mentraAuth from "@/utils/auth/authClient"
import {MentraAuthSession, MentraAuthUser} from "@/utils/auth/authProvider.types"
import {ensureDevModeForUser} from "@/utils/dev/devModeAllowlist"

interface AuthContextProps {
  user: MentraAuthUser | null
  session: MentraAuthSession | null
  loading: boolean
  /** Sign out; with `deleteAccount`, the account's data on this phone is erased instead of kept for its next sign-in. */
  logout: (options?: {deleteAccount?: boolean}) => Promise<void>
  signInWorkspace: () => Promise<void>
  /**
   * Company sign-in on hosted Mentra: Microsoft's sign-in for this work email's company, then Core's first exchange.
   * Rejects with a `CompanySignInRefusedError` when Microsoft or Core turns the person down.
   */
  signInWithCompany: (work: {email: string; domain: string}) => Promise<void>
  leaveWorkspace: (destination: "consumer" | "selector") => Promise<void>
}

const AuthContext = createContext<AuthContextProps>({
  user: null,
  session: null,
  loading: true,
  logout: async () => {},
  signInWorkspace: async () => {},
  signInWithCompany: async () => {},
  leaveWorkspace: async () => {},
})

function toMentraSession(session: DeploymentAuthSession | null): MentraAuthSession | null {
  if (!session) return null
  const {identity} = session
  const id = microsoftUserId(identity)
  return {
    token: session.accessToken,
    user: {
      id,
      email: identity.email,
      name: identity.displayName ?? identity.email ?? identity.subject,
      ...(identity.displayName?.trim() ? {fullName: identity.displayName.trim()} : {}),
      provider: "microsoft-entra",
    },
  }
}

export const AuthProvider: FC<{children: React.ReactNode}> = ({children}) => {
  const [session, setSession] = useState<MentraAuthSession | null>(null)
  const [user, setUser] = useState<MentraAuthUser | null>(null)
  const [loading, setLoading] = useState(true)
  const [_authEmail, setAuthEmail] = useSetting(SETTINGS.auth_email.key)
  const {activeDeployment, selectionResolved, store} = useDeployment()
  // The Microsoft sign-in this deployment is signed in with: a workspace's, or hosted Mentra's company sign-in.
  const microsoftAuth = useMemo<DeploymentAuthProvider | null>(
    () => microsoftSignInProvider(activeDeployment),
    [activeDeployment],
  )

  useEffect(() => {
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    setLoading(true)

    const applySession = (next: MentraAuthSession | null, allowTelemetry: boolean) => {
      if (cancelled) return
      // Before anything renders for this account, so every screen reads its settings.
      if (next?.user?.id) openAccountSettings(next.user.id)
      setSession(next)
      setUser(next?.user ?? null)
      Sentry.setUser(allowTelemetry && next?.user ? {id: next.user.id, email: next.user.email} : null)
      if (allowTelemetry && next?.user?.email) {
        setAuthEmail(next.user.email)
        if (activeDeployment.kind === "consumer") {
          void ensureDevModeForUser(next.user.email)
        }
      }
      setLoading(false)
    }

    if (activeDeployment.kind === "consumer" && !selectionResolved) {
      // A fresh install must not contact Mentra account services until the user
      // chooses the consumer path. Preserve seamless upgrades for already
      // signed-in consumers by recognizing their existing local token pair.
      void hasStoredAccountSession()
        .catch((error) => {
          console.warn("AuthContext: could not read the stored account session", error)
          return null
        })
        .then((hasExistingConsumerSession) => {
          if (cancelled) return
          if (hasExistingConsumerSession && !store.isSelectingWorkspace()) {
            store.restoreConsumerSessionSelection()
          } else {
            // Only a definite "no session": one that couldn't be read keeps the settings for the account.
            if (hasExistingConsumerSession === false) settleSignedOutAccountSettings()
            applySession(null, false)
          }
        })
    } else if (microsoftAuth) {
      const allowTelemetry = activeDeployment.manifest.telemetry
      unsubscribe = microsoftAuth.onStateChange((next) => applySession(toMentraSession(next), allowTelemetry))
      void microsoftAuth
        .getSession()
        .then((next) => applySession(toMentraSession(next), allowTelemetry))
        .catch((error) => {
          console.warn("AuthContext: failed to restore the Microsoft session", error)
          applySession(null, allowTelemetry)
        })
    } else {
      let authSubscription: {unsubscribe: () => void} | undefined

      void mentraAuth.getSession().then((res) => {
        if (res.is_error()) {
          console.error("AuthContext: Error getting initial session:", res.error)
          applySession(null, true)
          return
        }
        // No stored tokens at all: this phone is signed out.
        if (!res.value.token) settleSignedOutAccountSettings()
        applySession(res.value, true)
      })

      void (async () => {
        const res = await mentraAuth.onAuthStateChange((event, next: MentraAuthSession) => {
          console.log(`AuthContext: auth state ${event}, session ${next ? "present" : "absent"}`)
          applySession(next, true)
        })
        if (res.is_error()) return
        const changeData = res.value as {
          unsubscribe?: () => void
          data?: {subscription?: {unsubscribe: () => void}}
        }
        authSubscription =
          changeData.data?.subscription ??
          (typeof changeData.unsubscribe === "function" ? {unsubscribe: changeData.unsubscribe} : undefined)
        if (cancelled) authSubscription?.unsubscribe()
      })()

      unsubscribe = () => authSubscription?.unsubscribe()
    }

    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [activeDeployment, selectionResolved, setAuthEmail, store, microsoftAuth])

  const signInWorkspace = async () => {
    if (!microsoftAuth || activeDeployment.kind !== "workspace") throw new Error("No organization is active")
    setLoading(true)
    try {
      await providerCleanupSettled()
      const next = toMentraSession(await microsoftAuth.signIn())
      setSession(next)
      setUser(next?.user ?? null)
    } finally {
      setLoading(false)
    }
  }

  const signInWithCompany = async ({email, domain}: {email: string; domain: string}) => {
    const provider = companySignInProvider()
    setLoading(true)
    try {
      // A previous Microsoft account's sign-out must finish before MSAL stores this one.
      await providerCleanupSettled()
      const signedIn = await signInWithCompanyAccount({
        signInToMicrosoft: async (askAgain) => {
          // Asked again, the refused sign-in's account has to be gone from MSAL first.
          await providerCleanupSettled()
          return provider.signIn({loginHint: email, domainHint: domain, ...(askAgain ? {prompt: "login"} : {})})
        },
        enter: async (session) => {
          // Hosted Mentra, signed in with the company: Engine exchanges this Microsoft sign-in's token at Core, and
          // exchanges a fresh one each time Core refuses to renew the company session.
          store.selectCompanySignIn({source: "microsoft", email: session.identity.email ?? email})
          const next = toMentraSession(session)
          if (next?.user?.id) openAccountSettings(next.user.id)
          await mantle.init()
        },
        // Core's first exchange happens here, before the app opens, so a directory that isn't connected is told on
        // the sign-in screens.
        signInToCore: () => cloudClientService.signInToCore(),
        undo: async () => {
          try {
            // The person never entered the app with this account: the phone keeps its glasses.
            await LogoutUtils.performCompleteLogout({skipAuthSignOut: true, keepGlasses: true})
            await queueProviderCleanup(provider)
          } finally {
            await store.returnToMentra()
            setSession(null)
            setUser(null)
          }
        },
        forgetMicrosoftAccount: () => queueProviderCleanup(provider),
      })
      const next = toMentraSession(signedIn)
      setSession(next)
      setUser(next?.user ?? null)
      if (next?.user?.email) setAuthEmail(next.user.email)
    } finally {
      setLoading(false)
    }
  }

  const logout = async (options: {deleteAccount?: boolean} = {}) => {
    console.log("AuthContext: Starting logout process")
    try {
      if (microsoftAuth) {
        try {
          await LogoutUtils.performCompleteLogout({skipAuthSignOut: true, deleteAccount: options.deleteAccount})
          // Sign-out removes the Microsoft account too, so the next person signs in with their own.
          await queueProviderCleanup(microsoftAuth)
        } finally {
          // Log out of a workspace means leaving it, including its cached manifest; a future same-workspace
          // account switch must be a separate action. A company sign-in leaves the phone on hosted Mentra.
          if (activeDeployment.kind === "workspace") await store.clearSelection()
          else await store.returnToMentra()
        }
      } else {
        await LogoutUtils.performCompleteLogout({deleteAccount: options.deleteAccount})
        const logoutSuccessful = await LogoutUtils.verifyLogoutSuccess()
        if (!logoutSuccessful) console.warn("AuthContext: Logout verification failed, but continuing...")
      }
    } catch (error) {
      console.error("AuthContext: Error during logout:", error)
      throw error
    } finally {
      try {
        await clearDeploymentDebugOverrides()
      } finally {
        setSession(null)
        setUser(null)
      }
    }
  }

  const leaveWorkspace = async (destination: "consumer" | "selector") => {
    const workspaceAuthToClear = microsoftAuth

    // Leaving the unauthenticated workspace screen must never be blocked by
    // native provider cleanup. Workspace activation and workspace logout have
    // already performed the full local-data teardown; this path only removes
    // a possibly cached provider account and changes the deployment selection.
    // Switch immediately so a rejected or slow MSAL sign-out cannot trap the
    // user inside a workspace they have not signed in to.
    if (destination === "consumer") await store.returnToMentra()
    else await store.clearSelection()
    setSession(null)
    setUser(null)
    Sentry.setUser(null)

    if (workspaceAuthToClear) void queueProviderCleanup(workspaceAuthToClear)
  }

  return (
    <AuthContext.Provider value={{user, session, loading, logout, signInWorkspace, signInWithCompany, leaveWorkspace}}>
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  return useContext(AuthContext)
}
