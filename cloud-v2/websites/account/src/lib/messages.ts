/**
 * Every message the site shows. All are fixed: no request parameter and no
 * Supabase error message is ever displayed. The company sign-in messages name
 * the domain Core looked up, which is the person's own typing, checked to be a
 * domain (lib/company-signin).
 */
export const MESSAGES = {
  notConfigured: "Sign-in is not configured.",
  notFound: "Page not found",
  unexpected: "Something went wrong. Reload the page and try again.",
  invalidLink: "This sign-in link is not valid. Return to the site you came from and try again.",
  signInExpired: "This sign-in has expired. Return to the site you came from and start again.",
  authorizeFailed: "We could not finish signing you in. Return to the site you came from and try again.",
  signInRefused: "We could not sign you in with that account. Try again.",
  invalidCredentials: "The email or password is not correct.",
  emailNotConfirmed: "Confirm your email address first. Use the link we sent to your inbox.",
  rateLimited: "Too many attempts. Wait a few minutes and try again.",
  signInFailed: "Sign-in did not work. Try again.",
  googleFailed: "Could not open Google sign-in. Try again.",
  appleFailed: "Could not open Apple sign-in. Try again.",
  checkEmail: "Check your email to confirm your Mentra account.",
  signUpFailed: "Could not create your account. Try again.",
  weakPassword: "Choose a stronger password.",
  resetSent: "If an account exists for that email, we sent it a reset code.",
  resetFailed: "Could not reset your password. Try again.",
  invalidCode: "That code is not valid or has expired. Request a new one.",
  passwordUpdated: "Your password is updated. Sign in with your new password.",
  emailVerified: "Your email has been verified. Open the Mentra app to continue.",
  noConnections: "No sites are connected to your Mentra account.",
  connectionsFailed: "We could not load your connected apps. Reload the page to try again.",
  connectionsSignInFailed: "We could not sign you in to show your connected apps.",
  revokeFailed: "That site could not be revoked. Try again.",
  emailLinkFailed: "This link is invalid or has expired. Open the Mentra app to request a new one.",
  personalEmail: "This is a personal email. Sign in with it as a Mentra account.",
  companyNotFound: (domain: string) => `We couldn't find a work account for ${domain}. Check the email, or use a Mentra account instead.`,
  governmentCloud: (domain: string) => `${domain} is in Microsoft's US Government cloud, which Mentra doesn't support yet.`,
  microsoftUnavailable: "We couldn't reach Microsoft. Try again in a minute.",
  workEmailInvalid: "Enter your work email, like name@company.com.",
  companySignInNotOffered: "Company sign-in isn't available here. Use a Mentra account.",
  /** Before the connect link, when there is one: "…, or connect it if you're an IT admin." */
  companyNotConnected: (domain: string | null) => `${domain ?? "Your organization"} isn't connected to Mentra. Use another account`,
  notConnected: (domain: string, email: string) =>
    `Your IT team needs to connect ${domain} to Mentra before you can sign in with ${email}. They only do it once.`,
  notConnectedNoLink: (domain: string) => `Ask your IT team to connect ${domain} to Mentra. Until then, you can use a Mentra account.`,
  connectLinkCopied: "Link copied. Send it to your IT team.",
  connectLinkNotCopied: "Couldn't copy the link. Copy it from here:",
} as const;
