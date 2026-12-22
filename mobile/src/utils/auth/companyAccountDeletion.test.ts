import {AuthExpiredError, CoreRequestError, SessionChangedError} from "@mentra/cloud-client"

import {SignInChangedError} from "@/services/deployment/auth/DeploymentAuthProvider"

import {deleteCompanyAccountData, deletionRefusal} from "./companyAccountDeletion"

const mockCore = {
  deleteCompanyAccount: jest.fn(),
  declaredAge: jest.fn(),
}

jest.mock("@mentra/engine-host-internal", () => ({
  cloudClientService: {
    getCoreSession: () => ({coreUrl: "https://core.test", mentraUserId: "mu_person"}),
    core: {account: {deleteCompanyAccount: (...a: unknown[]) => mockCore.deleteCompanyAccount(...a), declaredAge: (...a: unknown[]) => mockCore.declaredAge(...a)}},
  },
}))
jest.mock("@/services/deployment/auth/createDeploymentAuthProvider", () => ({
  companySignInProvider: () => ({confirmSignIn: async () => "microsoft-token"}),
}))

describe("deleteCompanyAccountData", () => {
  beforeEach(() => {
    mockCore.deleteCompanyAccount.mockReset()
    mockCore.declaredAge.mockReset()
  })

  it("sends the confirmed sign-in's token as the signed-in account", async () => {
    mockCore.deleteCompanyAccount.mockResolvedValue(undefined)
    await expect(deleteCompanyAccountData()).resolves.toBe("deleted")
    expect(mockCore.deleteCompanyAccount).toHaveBeenCalledWith("microsoft-token", {expectedAccount: "mu_person"})
    expect(mockCore.declaredAge).not.toHaveBeenCalled()
  })

  it("passes on Core's refusal without asking again", async () => {
    const refused = new CoreRequestError(409, "last_owner")
    mockCore.deleteCompanyAccount.mockRejectedValue(refused)
    await expect(deleteCompanyAccountData()).rejects.toBe(refused)
    expect(mockCore.declaredAge).not.toHaveBeenCalled()
  })

  describe("when Core's answer is lost", () => {
    const lost = new CoreRequestError(0, "network_error")
    beforeEach(() => mockCore.deleteCompanyAccount.mockRejectedValue(lost))

    it("is deleted when the same sign-in now makes a new account", async () => {
      mockCore.declaredAge.mockRejectedValueOnce(new SessionChangedError("other_account"))
      await expect(deleteCompanyAccountData()).resolves.toBe("deleted")
      expect(mockCore.declaredAge).toHaveBeenCalledWith({expectedAccount: "mu_person"})
    })

    it("only may have been deleted when the session is over, which a disconnect or a removal also does", async () => {
      mockCore.declaredAge.mockRejectedValueOnce(new CoreRequestError(401, "unauthorized"))
      await expect(deleteCompanyAccountData()).resolves.toBe("ended")
      mockCore.declaredAge.mockRejectedValueOnce(new AuthExpiredError("ended"))
      await expect(deleteCompanyAccountData()).resolves.toBe("ended")
      mockCore.declaredAge.mockRejectedValueOnce(new SessionChangedError("signed_out"))
      await expect(deleteCompanyAccountData()).resolves.toBe("ended")
    })

    it("failed when the account still answers", async () => {
      mockCore.declaredAge.mockResolvedValue({declaredAge: null, declaredAt: null})
      await expect(deleteCompanyAccountData()).rejects.toBe(lost)
    })

    it("is unknown when the phone can't find out", async () => {
      mockCore.declaredAge.mockRejectedValue(new CoreRequestError(0, "network_error"))
      await expect(deleteCompanyAccountData()).resolves.toBe("unknown")
    })
  })
})

describe("deletionRefusal", () => {
  it("tells a cancelled Microsoft page, a changed sign-in and a last Owner apart from other failures", () => {
    expect(deletionRefusal(Object.assign(new Error("cancelled"), {code: "ENTRA_CANCELLED"}))).toBe("cancelled")
    expect(deletionRefusal(new SignInChangedError())).toBe("sign_in_changed")
    expect(deletionRefusal(new CoreRequestError(409, "last_owner"))).toBe("last_owner")
    expect(deletionRefusal(new CoreRequestError(403, "invalid_grant"))).toBe("failed")
    expect(deletionRefusal(new Error("network"))).toBe("failed")
    expect(deletionRefusal(undefined)).toBe("failed")
  })
})
