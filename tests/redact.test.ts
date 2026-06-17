import { describe, it, expect } from "vitest";
import { redactToken } from "../src/lib/redact";

describe("redactToken", () => {
  it("masks the token in a /verify URL", () => {
    expect(
      redactToken("http://localhost:3000/verify?token=deadbeef0123"),
    ).toBe("http://localhost:3000/verify?token=***");
  });

  it("masks the token inside a longer SMS body and keeps the rest", () => {
    const body =
      "Shield-ID: Fakturan från Acme AB på 5000 SEK har låsts. Granska: https://shieldid.se/verify?token=abc123DEF";
    const out = redactToken(body);
    expect(out).toContain("Fakturan från Acme AB på 5000 SEK");
    expect(out).toContain("token=***");
    expect(out).not.toContain("abc123DEF");
  });

  it("stops at a query-string separator", () => {
    expect(redactToken("/verify?token=abc&next=/x")).toBe(
      "/verify?token=***&next=/x",
    );
  });

  it("is case-insensitive on the parameter name", () => {
    expect(redactToken("?TOKEN=abc")).toBe("?TOKEN=***");
  });

  it("leaves text without a token untouched", () => {
    expect(redactToken("no token here")).toBe("no token here");
  });
});
