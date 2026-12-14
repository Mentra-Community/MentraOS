/**
 * The member policy in words: what each setting's switch says in Settings, which the audit log repeats when the
 * setting changes.
 */

import type { WorkspaceMemberPolicy } from "@mentra/workspace-contract";

export const MEMBER_POLICY_COPY: Record<keyof WorkspaceMemberPolicy, { label: string; note: string }> = {
  membersMayLeave: {
    label: "Members can leave this workspace",
    note: "When off, only an admin or owner can remove a member.",
  },
  membersMayJoinOthers: {
    label: "Members can join other workspaces",
    note: "When off, members can't accept another workspace's invitation.",
  },
  managedMembersMayOptOut: {
    label: "Managed members can opt out of being managed by this workspace",
    note: "For members whose phone this workspace manages. It takes effect once members can choose their managing workspace.",
  },
};
