/**
 * Whose sign-in a member's account is, as a small logo beside their name (`MemberView.signInProvider`): a Microsoft
 * work account's is Microsoft's. A Mentra account has none, so where one email is on two rows, the logo tells them apart.
 * Another provider is one more line in `PROVIDERS`; one this portal doesn't know yet shows nothing.
 */

import type { ComponentType } from "react";
import type { MemberView, SignInProvider } from "@mentra/workspace-contract";
import { cn } from "../lib/utils";
import { licenseStrings as t } from "../strings/licenses";

/** Microsoft's logo, in its own colors. Decorative: what it is on says the word. */
export function MicrosoftLogo({ className = "size-[18px]" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 21 21" aria-hidden="true" focusable="false">
      <rect x="1" y="1" width="9" height="9" fill="#f25022" />
      <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
      <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
      <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
    </svg>
  );
}

const PROVIDERS: Partial<Record<string, { name: string; Logo: ComponentType<{ className?: string }> }>> = {
  microsoft: { name: "Microsoft", Logo: MicrosoftLogo },
} satisfies Record<SignInProvider, unknown>;

export function SignInProviderMark({ provider, className }: { provider: MemberView["signInProvider"]; className?: string }) {
  const known = provider ? PROVIDERS[provider] : undefined;
  if (!known) return null;
  const label = t.members.signsInWith(known.name);
  return (
    <span role="img" aria-label={label} title={label} data-slot="sign-in-provider" className={cn("inline-flex shrink-0", className)}>
      <known.Logo className="size-3.5" />
    </span>
  );
}
