import { generateKeyPairSync } from "node:crypto"
import { describe, expect, it } from "vitest"
import { mintServiceAccountToken, readServiceAccountKey } from "../../src/provider/accounts.js"

describe("service account domain-wide delegation", () => {
  it("signs a JWT assertion and mints a short-lived access token in memory", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
    const keyJson = JSON.stringify({
      type: "service_account",
      client_email: "example@example-project.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
      token_uri: "https://oauth2.example.test/token",
    })
    expect(readServiceAccountKey(keyJson).clientEmail).toContain("gserviceaccount.com")
    let received = ""
    const fakeFetch: typeof fetch = async (_url, init) => {
      received = String(init?.body ?? "")
      return new Response(JSON.stringify({ access_token: "abc", expires_in: 3600 }), { status: 200, headers: { "Content-Type": "application/json" } })
    }
    const minted = await mintServiceAccountToken({
      keyJson,
      subject: "person@example.test",
      scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      alias: "work",
      fetchImpl: fakeFetch,
      now: () => 1_700_000_000_000,
    })
    expect(minted.access).toBe("abc")
    expect(minted.expiresAtMs).toBe(1_700_003_600_000)
    const assertion = new URLSearchParams(received).get("assertion")
    expect(assertion).toBeTruthy()
    const claims = JSON.parse(Buffer.from(assertion!.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>
    expect(claims["sub"]).toBe("person@example.test")
    expect(claims["scope"]).toBe("https://www.googleapis.com/auth/gmail.readonly")
    expect(claims["iss"]).toContain("gserviceaccount.com")
  })

  it("refuses malformed key JSON without echoing its value", () => {
    expect(() => readServiceAccountKey("not json")).toThrow(/AUTH_REQUIRED/)
    expect(() => readServiceAccountKey(JSON.stringify({ client_email: "x@example.test" }))).toThrow(/AUTH_REQUIRED/)
  })
})
