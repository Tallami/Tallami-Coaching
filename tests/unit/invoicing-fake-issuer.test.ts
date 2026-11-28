import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeIssuer } from "@/invoicing/fake-issuer";
import { IssuerRejectedError, IssuerUnavailableError, type VoucherRequest } from "@/invoicing/issuer";

// El servidor falso (`/arca/*`) lo suma la Tarea 2: acá `fetch` responde lo que dice el contrato
// escrito arriba de `src/invoicing/fake-issuer.ts`.

const BASE = "http://127.0.0.1:3111/arca";

const INVOICE_REQUEST: VoucherRequest = {
  kind: "invoice",
  number: 46,
  date: "2026-11-13",
  amountArsMinor: 6_750_000,
  serviceFrom: "2026-11-13",
  serviceTo: "2026-11-13",
  paymentDue: "2026-11-13",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** `fetch` falso que contesta `respond` y guarda cada pedido. */
function stubFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => respond(String(input), init));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("FakeIssuer", () => {
  test("only talks to this machine: any other address is refused when it is built", () => {
    for (const url of ["https://ejemplo.com/arca", "http://10.0.0.5/arca", "http://127.0.0.2/arca", "file:///etc/arca"]) {
      expect(() => new FakeIssuer(url), url).toThrow();
    }
    expect(() => new FakeIssuer("http://[::1]:3111/arca")).not.toThrow();
    expect(() => new FakeIssuer("http://localhost:3111/arca")).not.toThrow();
  });

  test("lastNumber asks GET {base}/last?kind= and reads the number", async () => {
    const fetchMock = stubFetch(() => json(200, { number: 45 }));

    await expect(new FakeIssuer(BASE).lastNumber("credit_note")).resolves.toBe(45);

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${BASE}/last?kind=credit_note`);
    expect(init?.method ?? "GET").toBe("GET");
  });

  test("authorize posts the request as JSON to {base}/vouchers and reads number, CAE and its due date", async () => {
    const fetchMock = stubFetch(() => json(200, { number: 46, cae: "75157992335329", caeDueOn: "2026-11-23" }));

    const authorized = await new FakeIssuer(`${BASE}/`).authorize(INVOICE_REQUEST);

    expect(authorized).toEqual({ number: 46, cae: "75157992335329", caeDueOn: "2026-11-23" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(`${BASE}/vouchers`);
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual(INVOICE_REQUEST);
  });

  test("a credit note goes with its associated invoice", async () => {
    const fetchMock = stubFetch(() => json(200, { number: 1, cae: "75157992335330", caeDueOn: "2026-11-30" }));
    const request: VoucherRequest = {
      ...INVOICE_REQUEST,
      kind: "credit_note",
      number: 1,
      date: "2026-11-20",
      paymentDue: "2026-11-20",
      associated: { kind: "invoice", number: 46, date: "2026-11-13" },
    };

    await new FakeIssuer(BASE).authorize(request);

    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual(request);
  });

  test("a 422 is a rejection, with the codes and the message the fake server sent", async () => {
    stubFetch(() => json(422, { codes: ["10016", "10246"], message: "Número o condición de IVA inválidos" }));

    const error = await new FakeIssuer(BASE).authorize(INVOICE_REQUEST).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(IssuerRejectedError);
    expect((error as IssuerRejectedError).codes).toEqual(["10016", "10246"]);
    expect((error as IssuerRejectedError).message).toContain("Número o condición de IVA inválidos");
  });

  test("find asks GET {base}/vouchers/{kind}/{number}; a 404 is not found", async () => {
    const found = { number: 46, date: "2026-11-13", amountArsMinor: 6_750_000, cae: "75157992335329", caeDueOn: "2026-11-23" };
    const fetchMock = stubFetch((url) => (url.endsWith("/vouchers/invoice/46") ? json(200, found) : json(404, {})));
    const issuer = new FakeIssuer(BASE);

    await expect(issuer.find("invoice", 46)).resolves.toEqual(found);
    await expect(issuer.find("credit_note", 7)).resolves.toBeNull();

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      `${BASE}/vouchers/invoice/46`,
      `${BASE}/vouchers/credit_note/7`,
    ]);
  });

  test("a search answer for another number than the one asked is ARCA unavailable, not that voucher", async () => {
    const other = { number: 47, date: "2026-11-13", amountArsMinor: 6_750_000, cae: "75157992335329", caeDueOn: "2026-11-23" };
    stubFetch(() => json(200, other));

    await expect(new FakeIssuer(BASE).find("invoice", 46)).rejects.toBeInstanceOf(IssuerUnavailableError);
  });

  test("a network failure, a 5xx, another status or an answer without the agreed shape is ARCA unavailable", async () => {
    const answers: Array<() => Response | Promise<Response>> = [
      () => Promise.reject(new TypeError("fetch failed")),
      () => json(503, { error: "caído" }),
      () => json(400, { error: "pedido raro" }),
      () => json(200, { numero: 46 }),
      () => new Response("<html>no es JSON</html>", { status: 200 }),
    ];

    for (const answer of answers) {
      stubFetch(answer);
      await expect(new FakeIssuer(BASE).authorize(INVOICE_REQUEST)).rejects.toBeInstanceOf(IssuerUnavailableError);
      await expect(new FakeIssuer(BASE).lastNumber("invoice")).rejects.toBeInstanceOf(IssuerUnavailableError);
    }
  });

  test("it never follows a redirect and does not wait forever", async () => {
    const fetchMock = stubFetch(() => json(200, { number: 45 }));

    await new FakeIssuer(BASE).lastNumber("invoice");

    const init = fetchMock.mock.calls[0][1];
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });
});
