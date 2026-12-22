import {AuthExpiredError, AuthUnavailableError, CoreRequestError, SessionChangedError} from "@mentra/cloud-client"

import {SignInChangedError} from "@/services/deployment/auth/DeploymentAuthProvider"

import {
  companyDeletionUnderway,
  deleteCompanyAccountData,
  deletionRefusal,
  runCompanyDeletion,
} from "./companyAccountDeletion"

const mockCore = {
  deleteCompanyAccount: jest.fn(),
  declaredAge: jest.fn(),
}

jest.mock("@mentra/engine-host-internal", () => ({
  cloudClientService: {
    getCoreSession: () => ({coreUrl: "https://core.test", mentraUserId: "mu_person"}),
    core: {
      account: {
        deleteCompanyAccount: (...a: unknown[]) => mockCore.deleteCompanyAccount(...a),
        declaredAge: (...a: unknown[]) => mockCore.declaredAge(...a),
      },
    },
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

    it("never says it failed when the session changed or ended while the request was out", async () => {
      for (const reason of [
        new SessionChangedError("other_account"),
        new SessionChangedError("signed_out"),
        new AuthUnavailableError("offline"),
        new AuthExpiredError("over"),
      ]) {
        mockCore.deleteCompanyAccount.mockRejectedValueOnce(reason)
        mockCore.declaredAge.mockRejectedValueOnce(new AuthExpiredError("over"))
        await expect(deleteCompanyAccountData()).resolves.toBe("ended")
      }
      expect(mockCore.declaredAge).toHaveBeenLastCalledWith({expectedAccount: "mu_person"})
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

describe("runCompanyDeletion", () => {
  it("is under way until the deletion and its sign-out are over, and says whether the person was signed out", async () => {
    let finish = (_signedOut: boolean) => {}
    const running = runCompanyDeletion(() => new Promise<boolean>((resolve) => (finish = resolve)))
    const underway = companyDeletionUnderway()
    expect(underway).not.toBeNull()
    finish(true)
    await running
    await expect(underway).resolves.toBe(true)
    expect(companyDeletionUnderway()).toBeNull()

    await expect(runCompanyDeletion(() => Promise.reject(new Error("broke")))).rejects.toThrow("broke")
    expect(companyDeletionUnderway()).toBeNull()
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
