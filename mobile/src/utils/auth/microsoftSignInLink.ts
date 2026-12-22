import * as Application from "expo-application"

/**
 * Whether a link is Microsoft's answer to a sign-in this app started: MSAL's redirect on iOS,
 * `msauth.<bundle ID>://auth`, which Microsoft Authenticator opens to come back. The native module hands it to MSAL
 * (`MentraEntraAuthAppDelegateSubscriber`), and iOS gives it to JavaScript's link handling too, where it is nobody's:
 * the sign-in goes on on the screen that started it. Android's (`msauth://<package>/…`) opens MSAL's own activity and
 * never comes here.
 */
export function isMicrosoftSignInAnswer(url: string): boolean {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]
  return scheme?.toLowerCase() === `msauth.${Application.applicationId}`.toLowerCase()
}
