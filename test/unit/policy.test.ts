import { describe, expect, it } from "vitest"
import { loadConfig } from "../../src/provider/domain/config.js"
import { extractRecipients, evaluatePolicy } from "../../src/provider/policy.js"

function configWith(rule: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return loadConfig(
    {
      accounts: { work: { mode: "interactive", enabledServices: ["gmail", "drive"], domains: ["example.test"] } },
      policy: { rules: [{ id: "r1", effect: "deny", ...rule }] },
      ...extra,
    },
    {},
  )
}

describe("deny-only policy", () => {
  it("denies selected categories and operations", () => {
    const config = configWith({ categories: ["delete"] })
    const call = { account: "work", profile: config.accounts["work"]!, service: "drive", category: "delete" as const, operation: "drive.trash_file", input: { fileId: "file-example" } }
    expect(evaluatePolicy(config, call).effect).toBe("deny")
    expect(evaluatePolicy(config, { ...call, category: "read", operation: "drive.search_files", input: {} }).effect).toBe("allow")
  })

  it("allows only named recipients and domains, and refuses unknown recipients", () => {
    const allowed = configWith({ categories: ["send"], allowedRecipientDomains: ["example.test"] })
    const profile = allowed.accounts["work"]!
    expect(
      evaluatePolicy(allowed, {
        account: "work",
        profile,
        service: "gmail",
        category: "send",
        operation: "gmail.send_message",
        input: { to: ["person@example.test"], subject: "Synthetic", body: "Synthetic" },
      }).effect,
    ).toBe("allow")
    expect(
      evaluatePolicy(allowed, {
        account: "work",
        profile,
        service: "gmail",
        category: "send",
        operation: "gmail.send_message",
        input: { to: ["person@outside.test"], subject: "Synthetic", body: "Synthetic" },
      }).effect,
    ).toBe("deny")
    const unknown = evaluatePolicy(allowed, {
      account: "work",
      profile,
      service: "gmail",
      category: "send",
      operation: "gmail.send_message",
      input: { draftId: "draft-example" },
    })
    expect(unknown.effect).toBe("deny")
    expect(unknown.code).toBe("RECIPIENTS_UNKNOWN")
  })

  it("refuses public link sharing when forbidden", () => {
    const config = configWith({ categories: ["share"], allowPublicSharing: false })
    const outcome = evaluatePolicy(config, {
      account: "work",
      profile: config.accounts["work"]!,
      service: "drive",
      category: "share",
      operation: "drive.share_file",
      input: { fileId: "file-example", role: "reader", permissionId: "anyoneWithLink" },
    })
    expect(outcome.effect).toBe("deny")
    expect(extractRecipients("drive.share_file", { permissionId: "anyoneWithLink" }).public).toBe(true)
  })

  it("denies any unresolved recipient entry or extra unnamed party under recipient constraints", () => {
    const allowed = configWith({ categories: ["send"], allowedRecipients: ["ana@example.test"] })
    const profile = allowed.accounts["work"]!
    const mixed = extractRecipients("gmail.send_message", { to: ["ana@example.test", "not-an-address"] })
    expect(mixed.known).toEqual([])
    expect(mixed.unknown).toBeDefined()
    const mixedOutcome = evaluatePolicy(allowed, {
      account: "work",
      profile,
      service: "gmail",
      category: "send",
      operation: "gmail.send_message",
      input: { to: ["ana@example.test", "not-an-address"], subject: "Synthetic", body: "Synthetic" },
    })
    expect(mixedOutcome.effect).toBe("deny")
    expect(mixedOutcome.code).toBe("RECIPIENTS_UNKNOWN")

    // Email-shaped text inside a display name is not an extra recipient.
    const displayName = extractRecipients("gmail.send_message", { to: ['"fake@outside.test" <ana@example.test>'] })
    expect(displayName.known).toEqual(["ana@example.test"])
    expect(displayName.unknown).toBeUndefined()
    const quoted = extractRecipients("gmail.send_message", { to: ['"a,b"@example.test'] })
    expect(quoted.known).toEqual(['"a,b"@example.test'])
    expect(quoted.unknown).toBeUndefined()
    const mixedCase = extractRecipients("gmail.send_message", { to: ['"A,B"@Example.TEST'] })
    expect(mixedCase.known).toEqual(['"A,B"@example.test'])
    const exactCase = configWith({ categories: ["send"], allowedRecipients: ['"A,B"@example.test'] })
    expect(
      evaluatePolicy(exactCase, {
        account: "work",
        profile: exactCase.accounts["work"]!,
        service: "gmail",
        category: "send",
        operation: "gmail.send_message",
        input: { to: ['"A,B"@Example.TEST'], subject: "Synthetic", body: "Synthetic" },
      }).effect,
    ).toBe("allow")
    expect(
      evaluatePolicy(exactCase, {
        account: "work",
        profile: exactCase.accounts["work"]!,
        service: "gmail",
        category: "send",
        operation: "gmail.send_message",
        input: { to: ['"a,b"@Example.TEST'], subject: "Synthetic", body: "Synthetic" },
      }).effect,
    ).toBe("deny")
    const apostrophe = extractRecipients("gmail.send_message", { to: ["o'brien@example.test"] })
    expect(apostrophe.known).toEqual(["o'brien@example.test"])
    const ambiguous = extractRecipients("gmail.send_message", { to: "ana@example.test, not-a-mailbox" })
    expect(ambiguous.known).toEqual([])
    expect(ambiguous.unknown).toBeDefined()

    // One named recipient does not resolve a second party named in another flag.
    const share = configWith({ categories: ["share"], allowedRecipientDomains: ["example.test"] })
    const shareOutcome = evaluatePolicy(share, {
      account: "work",
      profile: share.accounts["work"]!,
      service: "drive",
      category: "share",
      operation: "drive.share_file",
      input: { fileId: "file-example", role: "reader", emailAddress: "ana@example.test", chatSpaceId: "spaces/AAAA" },
    })
    expect(shareOutcome.effect).toBe("deny")
    expect(shareOutcome.code).toBe("RECIPIENTS_UNKNOWN")

    // Chat membership emails are recipient flags too.
    const chat = evaluatePolicy(share, {
      account: "work",
      profile: share.accounts["work"]!,
      service: "chat",
      category: "share",
      operation: "chat.add_membership",
      input: { conversationId: "spaces/AAAA", memberEmail: "ana@example.test" },
    })
    expect(chat.effect).toBe("allow")
    const chatOutside = evaluatePolicy(share, {
      account: "work",
      profile: share.accounts["work"]!,
      service: "chat",
      category: "share",
      operation: "chat.update_membership",
      input: { conversationId: "spaces/AAAA", memberEmail: "outside@elsewhere.test", role: "ROLE_MEMBER" },
    })
    expect(chatOutside.effect).toBe("deny")
  })

  it("requires explicit file roots for local file input and export", () => {
    const config = loadConfig(
      {
        accounts: { work: { mode: "interactive", enabledServices: ["gmail", "drive"], domains: ["example.test"] } },
        execution: { allowedReadRoots: ["/home/example/read"], allowedWriteRoots: ["/home/example/write"] },
      },
      {},
    )
    const profile = config.accounts["work"]!
    expect(
      evaluatePolicy(config, {
        account: "work",
        profile,
        service: "drive",
        category: "export",
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: "/home/example/other/file" },
      }).effect,
    ).toBe("deny")
    expect(
      evaluatePolicy(config, {
        account: "work",
        profile,
        service: "drive",
        category: "export",
        operation: "drive.download_file_content",
        input: { fileId: "file-example", destinationPath: "/home/example/write/file" },
      }).effect,
    ).toBe("allow")
  })
})
