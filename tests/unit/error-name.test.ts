import { describe, expect, test } from "vitest";
import { errorName } from "@/lib/error-name";

describe("errorName", () => {
  test("is the name of an error, never its message, which can carry an address or a secret", () => {
    class IssuerRejectedError extends Error {
      name = "IssuerRejectedError";
    }

    expect(errorName(new TypeError("postgres://usuario:clave@host/base"))).toBe("TypeError");
    expect(errorName(new IssuerRejectedError("con la clave adentro"))).toBe("IssuerRejectedError");
  });

  test("of something that is not an error, only its type", () => {
    expect(errorName("un texto con la clave")).toBe("string");
    expect(errorName(undefined)).toBe("undefined");
    expect(errorName({ message: "con la clave" })).toBe("object");
  });
});
