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
