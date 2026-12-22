import { describe, expect, test } from "bun:test";
import type { AuditEventView } from "@mentra/workspace-contract";
import { actionLabel, actorLabel, describeAuditEvent, plainText, rawLines, readableChanges } from "./lib/audit";
import { formatDate } from "./lib/format";

const ALEX = { kind: "user" as const, email: "alex@acme.test", credentialId: null, service: null };

function event(action: string, fields: Partial<AuditEventView> = {}): AuditEventView {
  return {
    eventId: "evt_1",
    action,
    actor: ALEX,
    target: null,
    before: null,
    after: null,
    occurredAt: "2026-10-12T10:00:00.000Z",
    ...fields,
  };
}

const say = (e: AuditEventView) => plainText(describeAuditEvent(e).summary);
const notes = (e: AuditEventView) => describeAuditEvent(e).notes;

describe("audit events as sentences", () => {
  test("invitations name the invited address and the role, capitalised", () => {
    expect(
      say(
        event("invitation.created", {
          target: { invitationId: "winv_1", email: "jamie@acme.test" },
          after: { email: "jamie@acme.test", role: "member", expiresAt: "2026-10-26T01:31:56.560Z" },
        }),
      ),
    ).toBe("Invited jamie@acme.test as Member");
    expect(
      say(
        event("invitation.revoked", {
          target: { invitationId: "winv_1", email: "jamie@acme.test" },
          before: { status: "pending", role: "member" },
          after: { status: "revoked" },
        }),
      ),
    ).toBe("Revoked the invitation for jamie@acme.test (Member)");
    expect(
      say(
        event("invitation.revoked", {
          target: { invitationId: "winv_1", email: "jamie@acme.test" },
          before: { status: "pending", role: "developer" },
          after: { status: "revoked", reason: "superseded", supersededBy: "winv_2" },
        }),
      ),
    ).toBe("Replaced the invitation for jamie@acme.test (Developer) with a new one");
    expect(
      say(
        event("invitation.revoked", {
          target: { invitationId: "winv_1", email: "jamie@acme.test" },
          before: { status: "pending", role: "admin" },
          after: { status: "revoked", reason: "inviter_account_deleted" },
        }),
      ),
    ).toBe("Revoked the invitation for jamie@acme.test (Admin) because the inviter's account was deleted");
  });

  test("events recorded before Core named the subject still read sensibly", () => {
    expect(
      say(event("invitation.revoked", { target: { invitationId: "winv_1" }, before: { status: "pending", role: "member" }, after: { status: "revoked" } })),
    ).toBe("Revoked an invitation (Member)");
    expect(
      say(event("invitation.revoked", { target: { invitationId: "winv_1" }, before: { role: "member" }, after: { reason: "superseded" } })),
    ).toBe("Replaced an invitation (Member) with a new one");
    expect(
      say(event("membership.role_changed", { target: { membershipId: "wm_1", mentraUserId: "u_1" }, before: { role: "member" }, after: { role: "developer" } })),
    ).toBe("Changed a member from Member to Developer");
    expect(say(event("membership.removed", { target: { membershipId: "wm_1" }, before: { role: "developer", status: "active" } }))).toBe(
      "Removed a member (Developer)",
    );
    expect(say(event("membership.added", { target: { membershipId: "wm_1" }, after: { role: "member" } }))).toBe(
      "Joined the workspace as Member",
    );
    expect(say(event("invitation.accepted", { target: { invitationId: "winv_1", membershipId: "wm_1" } }))).toBe(
      "Accepted an invitation",
    );
    expect(say(event("membership.ownership_recovered", { target: { membershipId: "wm_1" }, before: { role: null }, after: { role: "owner" } }))).toBe(
      "Added a new Owner",
    );
    expect(say(event("credential.revoked", { target: { credentialId: "01ABC" } }))).toBe("Revoked a key");
    // Nothing at all recorded: still a sentence, never "undefined".
    for (const action of ["workspace.created", "workspace.renamed", "workspace.deleted", "invitation.created", "membership.left"]) {
      expect(say(event(action))).not.toContain("undefined");
      expect(say(event(action))).not.toContain("null");
    }
  });

  test("memberships: role changes, joining, leaving, removal and recovery", () => {
    expect(
      say(
        event("membership.role_changed", {
          target: { membershipId: "wm_1", mentraUserId: "u_1", email: "priya@acme.test" },
          before: { role: "member" },
          after: { role: "developer" },
        }),
      ),
    ).toBe("Changed priya@acme.test from Member to Developer");
    // Accepting an invitation records the new member as the actor.
    const joined = event("membership.added", {
      actor: { ...ALEX, email: "Jamie@Acme.test" },
      target: { membershipId: "wm_1", email: "jamie@acme.test" },
      before: { role: null },
      after: { role: "developer" },
    });
    expect(say(joined)).toBe("Joined the workspace as Developer");
    expect(say({ ...joined, actor: ALEX })).toBe("Added jamie@acme.test as Developer");
    // Company sign-in places the person themselves, and the note says how.
    const placed = { ...joined, after: { role: "member", via: "company_sign_in" } };
    expect(say(placed)).toBe("Joined the workspace as Member");
    expect(notes(placed)).toEqual(["Through company sign-in with Microsoft."]);
    expect(notes(joined)).toEqual([]);

    const removed = event("membership.removed", {
      target: { membershipId: "wm_1", email: "dana@acme.test" },
      before: { role: "developer", status: "active" },
      after: { status: "ended", endedReason: "removed", revokedCredentialIds: ["01A", "01B"], revokedInvitationIds: ["winv_1"] },
    });
    expect(say(removed)).toBe("Removed dana@acme.test (Developer)");
    expect(notes(removed)).toEqual(["Their 2 keys and 1 pending invitation were revoked with it."]);
    expect(
      say({ ...removed, after: { status: "ended", endedReason: "account_deleted", revokedCredentialIds: [], revokedInvitationIds: [] } }),
    ).toBe("Removed dana@acme.test (Developer) because their account was deleted");
    expect(notes({ ...removed, after: { revokedCredentialIds: [], revokedInvitationIds: [] } })).toEqual([]);

    const left = event("membership.left", {
      target: { membershipId: "wm_1", email: "dana@acme.test" },
      before: { role: "admin", status: "active" },
      after: { status: "ended", revokedCredentialIds: ["01A"], revokedInvitationIds: [] },
    });
    expect(say(left)).toBe("Left the workspace (Admin)");
    expect(notes(left)).toEqual(["Their 1 key was revoked with it."]);
    expect(notes({ ...left, after: { endedReason: "left", revokedCredentialIds: [], revokedInvitationIds: [], companySignInBlocked: true } })).toEqual([
      "Company sign-in won't add them back until they're invited again or allowed back.",
    ]);

    expect(
      say(event("membership.ownership_recovered", { target: { membershipId: "wm_1", email: "heir@acme.test" }, before: { role: "member" }, after: { role: "owner" } })),
    ).toBe("Made heir@acme.test an Owner (was Member)");
  });

  test("the workspace and its keys", () => {
    expect(say(event("workspace.created", { target: { workspaceId: "ws_1", membershipId: "wm_1" }, after: { name: "Acme", role: "owner" } }))).toBe(
      "Created the workspace Acme",
    );
    // Made for someone else, it names the first Owner; a key's event always does, since its email is its creator's.
    const forOwner = {
      target: { workspaceId: "ws_1", membershipId: "wm_1", mentraUserId: "mu_1", email: "dana@acme.test" },
      after: { name: "Northwind", role: "owner" },
    };
    expect(say(event("workspace.created", forOwner))).toBe("Created the workspace Northwind with dana@acme.test as Owner");
    expect(say(event("workspace.created", { ...forOwner, target: { ...forOwner.target, email: "alex@acme.test" } }))).toBe(
      "Created the workspace Northwind",
    );
    const KEY = { kind: "credential" as const, email: "alex@acme.test", credentialId: "01ABC", credentialName: "Sales", service: null };
    expect(say(event("workspace.created", { ...forOwner, actor: KEY, target: { ...forOwner.target, email: "alex@acme.test" } }))).toBe(
      "Created the workspace Northwind with alex@acme.test as Owner",
    );
    expect(say(event("workspace.renamed", { before: { name: "A" }, after: { name: "B" } }))).toBe("Renamed the workspace from A to B");
    const policyChange = event("workspace.member_policy_changed", {
      before: { membersMayLeave: true, membersMayJoinOthers: false },
      after: { membersMayLeave: false, membersMayJoinOthers: true },
    });
    expect(say(policyChange)).toBe("Changed what members can do");
    expect(notes(policyChange)).toEqual([
      "Members can leave this workspace: turned off.",
      "Members can join other workspaces: turned on.",
    ]);
    expect(actionLabel("workspace.member_policy_changed")).toBe("Member settings changed");
    expect(say(event("workspace.deleted", { before: { name: "Acme", status: "active" }, after: { status: "deleted" } }))).toBe(
      "Deleted the workspace Acme",
    );
    const key = event("credential.created", {
      target: { credentialId: "01ABC", prefix: "msk", credentialKind: "workspace", workspaceId: "ws_1", name: "CI publisher" },
      after: { scopes: ["read"], expiresAt: null, createdByMembershipId: "wm_1" },
    });
    expect(say(key)).toBe("Created the key CI publisher (Read)");
    expect(say({ ...key, after: { scopes: ["read", "write"], expiresAt: "2026-12-31T23:59:59.000Z" } })).toBe(
      `Created the key CI publisher (Read/Write, expires ${formatDate("2026-12-31T23:59:59.000Z")})`,
    );
    // An older key's event, from before keys were Read or Read/Write, still reads.
    expect(say({ ...key, after: { scopes: ["miniapps.publish"], packageNames: ["com.acme.a"], expiresAt: null } })).toBe(
      "Created the key CI publisher",
    );
    const changed = event("credential.scopes_changed", {
      target: { credentialId: "01ABC", name: "CI publisher" },
      before: { scopes: ["tools.read", "tools.write"] },
      after: { scopes: ["read", "write"], reason: "read_write_keys" },
    });
    expect(say(changed)).toBe("Changed the key CI publisher to Read/Write");
    expect(actionLabel("credential.scopes_changed")).toBe("Key permissions changed");
    expect(say(event("credential.revoked", { target: { credentialId: "01ABC", name: "CI publisher" }, before: { revokedAt: null } }))).toBe(
      "Revoked the key CI publisher",
    );
  });

  test("deletion holds say what holds the workspace, by the service that holds it", () => {
    const STORE = { kind: "service" as const, email: null, credentialId: null, service: "store" };
    const target = { workspaceId: "ws_1", service: "store" };
    const held = (after: Record<string, unknown>, before: Record<string, unknown> | null = null) =>
      event("workspace.deletion_hold_set", { actor: STORE, target, before, after });
    expect(say(held({ reason: "owns_miniapps", count: 3 }))).toBe("Held the workspace from deletion for 3 miniapps");
    expect(say(held({ reason: "owns_miniapps", count: 1 }, { reason: "owns_miniapps", count: 2 }))).toBe(
      "Held the workspace from deletion for 1 miniapp",
    );
    expect(say(held({ reason: "owns_miniapps", count: null }))).toBe("Held the workspace from deletion for its miniapps");
    expect(
      say(event("workspace.deletion_hold_set", { actor: STORE, target: { ...target, service: "fleet" }, after: { reason: "manages_devices", count: 4 } })),
    ).toBe("Held the workspace from deletion (manages devices: 4)");
    expect(
      say(event("workspace.deletion_hold_cleared", { actor: STORE, target, before: { reason: "owns_miniapps", count: 1 }, after: null })),
    ).toBe("Stopped holding the workspace from deletion");
    expect(actorLabel(STORE)).toBe("Store service");
  });

  test("names are marked to stand out, and nothing internal shows in the sentence", () => {
    const { summary } = describeAuditEvent(
      event("membership.role_changed", {
        target: { membershipId: "wm_01SECRETLOOKING", mentraUserId: "mu_01X", email: "priya@acme.test" },
        before: { role: "member" },
        after: { role: "developer" },
      }),
    );
    expect(summary).toContainEqual({ strong: "priya@acme.test" });
    expect(summary).toContainEqual({ strong: "Developer" });
    expect(plainText(summary)).not.toContain("wm_");
    expect(plainText(summary)).not.toContain("mu_");
  });

  test("an action this UI does not know shows readable changes: ids hidden, dates formatted, lists as lists, no 'none →'", () => {
    const unknown = event("workspace.something_new", {
      before: { role: "member", tags: null, membershipId: "wm_1", same: "x" },
      after: { role: "admin", tags: ["a", "b"], membershipId: "wm_2", same: "x", expiresAt: "2026-10-26T01:31:56.560Z", gone: null },
    });
    expect(say(unknown)).toBe("workspace.something_new");
    const lines = notes(unknown);
    expect(lines).toContain("Role: Member → Admin");
    expect(lines).toContain("Tags: a, b");
    expect(lines.some((line) => line.startsWith("Expires at: ") && !line.includes("2026-10-26T"))).toBe(true);
    expect(lines.join("\n")).not.toContain("none");
    expect(lines.join("\n")).not.toContain("wm_");
    expect(lines.join("\n")).not.toContain("Same");
    expect(readableChanges({ before: { role: "member" }, after: { role: null } })).toEqual(["Role: Member (removed)"]);
  });

  test("product and license events read as plain labels, not their action names", () => {
    expect(["license.written", "license.ended", "seat.assigned", "seat.released"].map(actionLabel)).toEqual([
      "Subscriptions bought or changed",
      "Subscriptions ended",
      "Subscription assigned",
      "Subscription released",
    ]);
    const assigned = event("seat.assigned", {
      target: { licenseId: "lic_1", membershipId: "wm_1", mentraUserId: "mu_1", email: "priya@acme.test" },
      after: { assignedAt: "2026-10-12T10:00:00.000Z", seatsUsed: 1, quantity: 5 },
    });
    expect(say(assigned)).toBe("Subscription assigned");
    // The field is `seatsUsed`; the person reads "Subscriptions assigned".
    expect(notes(assigned)).toEqual(expect.arrayContaining(["Subscriptions assigned: 1", "Quantity: 5"]));
    expect([...notes(assigned), say(assigned)].filter((line) => /\bseats?\b/i.test(line))).toEqual([]);
    expect(notes(assigned).join("\n")).not.toContain("wm_");
  });

  test("the raw details keep everything as recorded", () => {
    expect(
      rawLines(
        event("invitation.revoked", {
          target: { invitationId: "winv_1", email: "jamie@acme.test" },
          before: { status: "pending", role: "member" },
          after: { status: "revoked" },
        }),
      ),
    ).toEqual(["invitationId: winv_1", "email: jamie@acme.test", "status: pending → revoked", "role: member → none"]);
  });
});

describe("who did it", () => {
  test("a person by email, a service on someone's behalf, the system", () => {
    expect(actorLabel(ALEX)).toBe("alex@acme.test");
    expect(actorLabel({ kind: "user", email: null, credentialId: null, service: null })).toBe("A user");
    expect(actorLabel({ kind: "service", email: "dana@acme.test", credentialId: null, service: "store" })).toBe(
      "Store service, for dana@acme.test",
    );
    expect(actorLabel({ kind: "service", email: null, credentialId: null, service: "store" })).toBe("Store service");
    expect(actorLabel({ kind: "credential", email: null, credentialId: "01ABC", service: null })).toBe("Key 01ABC");
    expect(actorLabel({ kind: "system", email: null, credentialId: null, service: null })).toBe("System");
  });

  test("an operator key by its name and the person who created it", () => {
    expect(actorLabel({ kind: "credential", email: "alex@acme.test", credentialId: "01ABC", credentialName: "Sales tooling", service: null })).toBe(
      "Key Sales tooling, created by alex@acme.test",
    );
    // An older Core sends no name: the id stands in for it.
    expect(actorLabel({ kind: "credential", email: "alex@acme.test", credentialId: "01ABC", service: null })).toBe(
      "Key 01ABC, created by alex@acme.test",
    );
    expect(actorLabel({ kind: "credential", email: null, credentialId: null, credentialName: null, service: null })).toBe("A key");
  });
});

describe("company sign-in events", () => {
  test("connecting names the directory's domain, and says when it was connected again", () => {
    const connected = event("company_sign_in.connected", {
      target: { workspaceId: "ws_1", directoryId: "4a1c2b3d-0000-4000-8000-00000000a001" },
      before: { status: null },
      after: { status: "connected", domain: "acme.test" },
    });
    expect(actionLabel("company_sign_in.connected")).toBe("Company sign-in connected");
    expect(say(connected)).toBe("Connected the Microsoft directory of acme.test for company sign-in");
    expect(say({ ...connected, action: "company_sign_in.reconnected" })).toBe(
      "Reconnected the Microsoft directory of acme.test for company sign-in",
    );
    expect(say({ ...connected, after: { status: "connected" } })).toBe("Connected a Microsoft directory for company sign-in");
  });

  test("disconnecting names the directory's domain and says its people can't sign in", () => {
    const disconnected = event("company_sign_in.disconnected", {
      target: { workspaceId: "ws_1", directoryId: "4a1c2b3d-0000-4000-8000-00000000a001" },
      before: { status: "connected" },
      after: { status: "disconnected", domain: "acme.test" },
    });
    expect(actionLabel("company_sign_in.disconnected")).toBe("Company sign-in disconnected");
    expect(say(disconnected)).toBe("Disconnected the Microsoft directory of acme.test");
    expect(notes(disconnected)).toEqual(["Its people can't sign in with Microsoft until it's connected again."]);
    expect(say({ ...disconnected, after: { status: "disconnected" } })).toBe("Disconnected a Microsoft directory");
  });

  test("approving Intune app protection names the directory's domain", () => {
    const approved = event("company_sign_in.intune_approved", {
      target: { workspaceId: "ws_1", directoryId: "4a1c2b3d-0000-4000-8000-00000000a001" },
      before: {},
      after: { domain: "acme.test" },
    });
    expect(actionLabel("company_sign_in.intune_approved")).toBe("Intune app protection approved");
    expect(say(approved)).toBe("Approved Intune app protection for acme.test");
    expect(say({ ...approved, after: {} })).toBe("Approved Intune app protection");
  });

  test("the Microsoft requirement says which way it changed", () => {
    const on = event("company_sign_in.require_microsoft_changed", {
      before: { requireMicrosoftSignIn: false },
      after: { requireMicrosoftSignIn: true },
    });
    expect(say(on)).toBe("Required members to sign in with their organization's Microsoft account");
    expect(say({ ...on, after: { requireMicrosoftSignIn: false } })).toBe("Stopped requiring members to sign in with Microsoft");
  });

  test("removing a company person says their sign-in won't add them back; allowing them back says it will", () => {
    const removed = event("membership.removed", {
      target: { membershipId: "wm_1", email: "bob@acme.test" },
      before: { role: "member", status: "active" },
      after: { status: "ended", endedReason: "removed", revokedCredentialIds: [], revokedInvitationIds: [], companySignInBlocked: true },
    });
    expect(say(removed)).toBe("Removed bob@acme.test (Member)");
    expect(notes(removed)).toEqual(["Company sign-in won't add them back until they're invited again or allowed back."]);

    const back = event("company_sign_in.allowed_back", {
      target: { membershipId: "wm_1", mentraUserId: "u_bob", email: "bob@acme.test" },
      before: { removedAt: "2026-10-12T09:00:00.000Z" },
      after: {},
    });
    expect(actionLabel("company_sign_in.allowed_back")).toBe("Allowed back through company sign-in");
    expect(say(back)).toBe("Allowed bob@acme.test back");
    expect(notes(back)).toEqual(["Their next company sign-in adds them to the workspace again."]);
    expect(say({ ...back, target: { membershipId: "wm_1" } })).toBe("Allowed a removed member back");
  });
});
