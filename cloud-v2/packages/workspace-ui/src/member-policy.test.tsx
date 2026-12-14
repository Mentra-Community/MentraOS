import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { DEFAULT_MEMBER_POLICY, type WorkspaceMemberPolicy } from "@mentra/workspace-contract";
import { MemberPolicyPanel, WorkspaceSettingsPanel } from "./components/settings-panel";
import { MEMBER_POLICY_COPY } from "./strings/member-policy";
import { cleanup, click, findAll, render, setupDom, teardownDom } from "./test-dom";
import { detailFor, offlineApi, renderSeeded, WORKSPACE_ID } from "./test-fixtures";

beforeAll(setupDom);
afterAll(teardownDom);
afterEach(cleanup);

const switches = () => findAll<HTMLInputElement>('input[role="switch"]');

describe("member policy panel", () => {
  test("one switch per setting, named by its label, showing the policy", async () => {
    const policy: WorkspaceMemberPolicy = { ...DEFAULT_MEMBER_POLICY, membersMayJoinOthers: false };
    await render(<MemberPolicyPanel policy={policy} busy={false} error={null} onChange={() => {}} />);
    expect(switches().map((input) => input.labels?.[0]?.textContent)).toEqual([
      MEMBER_POLICY_COPY.membersMayLeave.label,
      MEMBER_POLICY_COPY.membersMayJoinOthers.label,
      MEMBER_POLICY_COPY.managedMembersMayOptOut.label,
    ]);
    expect(switches().map((input) => input.checked)).toEqual([true, false, true]);
  });

  test("flipping a switch asks for that setting alone", async () => {
    const onChange = mock((_changes: Partial<WorkspaceMemberPolicy>) => {});
    await render(<MemberPolicyPanel policy={DEFAULT_MEMBER_POLICY} busy={false} error={null} onChange={onChange} />);
    await click(switches()[0]!);
    await click(switches()[2]!);
    expect(onChange.mock.calls.map(([changes]) => changes)).toEqual([{ membersMayLeave: false }, { managedMembersMayOptOut: false }]);
  });

  test("while a change is being saved the switches are disabled", async () => {
    await render(<MemberPolicyPanel policy={DEFAULT_MEMBER_POLICY} busy error={null} onChange={() => {}} />);
    expect(switches().every((input) => input.disabled)).toBe(true);
  });
});

describe("settings panel: member policy", () => {
  const markupFor = (detail: ReturnType<typeof detailFor>) => {
    const { api } = offlineApi();
    return renderSeeded(api, { detail }, <WorkspaceSettingsPanel api={api} workspaceId={WORKSPACE_ID} />);
  };
  const LEAVE_DISABLED = /<button[^>]*aria-label="Leave workspace"[^>]*disabled=""/;
  const NOT_ALLOWED = "owners don&#x27;t let members leave";

  test("only an owner sees the switches; a server that sends no policy means everything is allowed", () => {
    const owner = markupFor(detailFor("owner"));
    for (const { label } of Object.values(MEMBER_POLICY_COPY)) expect(owner).toContain(label);
    expect(owner.match(/role="switch"[^>]*checked=""/g)).toHaveLength(3);
    for (const role of ["member", "developer", "admin"] as const) {
      expect(markupFor(detailFor(role))).not.toContain('role="switch"');
    }
  });

  test("while members may not leave, Leave is disabled for a member and says why; an owner still leaves", () => {
    const memberPolicy = { ...DEFAULT_MEMBER_POLICY, membersMayLeave: false };
    for (const role of ["member", "admin"] as const) {
      const markup = markupFor({ ...detailFor(role), memberPolicy });
      expect(markup).toContain(NOT_ALLOWED);
      expect(markup).toMatch(LEAVE_DISABLED);
    }
    const owner = markupFor({ ...detailFor("owner"), memberPolicy });
    expect(owner).not.toContain(NOT_ALLOWED);
    expect(owner.match(/role="switch"[^>]*checked=""/g)).toHaveLength(2);
    expect(markupFor(detailFor("member"))).not.toMatch(LEAVE_DISABLED);
  });
});
