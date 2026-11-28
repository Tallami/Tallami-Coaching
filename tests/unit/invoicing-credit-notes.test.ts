import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Db } from "@/db/client";
import { electronicVouchers, sales } from "@/db/schema";
import { IssuerUnavailableError } from "@/invoicing/issuer";
import { ATTEMPT_GRACE_MS } from "@/invoicing/policy";
import { creditSale, invoiceSale, retryPendingVouchers } from "@/invoicing/vouchers";
import { createTestDb } from "../helpers/db";
import {
  MemoryIssuer,
  TEST_PRODUCTION_CONFIG,
  after,
  at,
  creditNotesOf,
  insertCollectedSale,
  saleRow,
  vouchersOf,
} from "../helpers/invoicing";

const CONFIG = TEST_PRODUCTION_CONFIG;
const MINUTE_MS = 60_000;
/** El 13 de noviembre a las 15:00 en Argentina: el día del cobro de las ventas de prueba. */
const NOW = new Date("2026-11-13T15:00:00.000-03:00");
/** Una hora después. */
const LATER = after(NOW, 60 * MINUTE_MS);
/** Pasada la espera de un intento sin respuesta, contada desde `LATER`. */
const AFTER_GRACE = after(LATER, ATTEMPT_GRACE_MS + MINUTE_MS);

let db: Db;
let issuer: MemoryIssuer;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(NOW);
  db = await createTestDb();
  issuer = new MemoryIssuer();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Desde acá la base no deja crear notas de crédito: una falla que no es del emisor. */
async function failCreditNoteInserts(): Promise<void> {
  await db.execute(sql`
    create function sin_notas() returns trigger language plpgsql
    as $$ begin if new.kind = 'credit_note' then raise exception 'falla de la base'; end if; return new; end $$`);
  await db.execute(sql`
    create trigger sin_notas before insert on electronic_vouchers
    for each row execute function sin_notas()`);
}

async function allowCreditNoteInserts(): Promise<void> {
  await db.execute(sql`drop trigger sin_notas on electronic_vouchers`);
}

/** Una venta cobrada el 13/11 con su factura autorizada (la 46). */
async function invoicedSale(): Promise<string> {
  const saleId = await insertCollectedSale(db);
  await invoiceSale(db, issuer, CONFIG, saleId, NOW);
  return saleId;
}

describe("creditSale", () => {
  test("a sale with its invoice gets a Nota de Crédito C for the total, associated to it; another call creates no other", async () => {
    const saleId = await invoicedSale();
    const [invoice] = await vouchersOf(db, saleId);
    const refundDay = new Date("2026-11-20T10:00:00.000-03:00");

    const note = await creditSale(db, issuer, CONFIG, saleId, {}, at(refundDay));

    expect(note).toMatchObject({
      saleId,
      kind: "credit_note",
      status: "authorized",
      number: 1,
      amountArsMinor: 6_750_000,
      issuedOn: "2026-11-20",
      late: false,
      associatedVoucherId: invoice.id,
    });
    expect(issuer.authorizeCalls.at(-1)).toEqual({
      kind: "credit_note",
      number: 1,
      date: "2026-11-20",
      amountArsMinor: 6_750_000,
      serviceFrom: "2026-11-13",
      serviceTo: "2026-11-13",
      paymentDue: "2026-11-20",
      associated: { kind: "invoice", number: 46, date: "2026-11-13" },
    });

    const again = await creditSale(db, issuer, CONFIG, saleId, {}, refundDay);

    expect(again?.id).toBe(note?.id);
    const notes = await creditNotesOf(db, saleId);
    expect(notes).toHaveLength(1);
    expect(notes[0].voucherType).toBe(13);
    expect(issuer.authorizeCalls).toHaveLength(2);
  });

  test("a partial amount credits that amount; one that would take the notes past the total is not created", async () => {
    const saleId = await invoicedSale();

    const partial = await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 2_000_000 }, at(LATER));
    const tooMuch = await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 4_750_001 }, LATER);
    const rest = await creditSale(db, issuer, CONFIG, saleId, {}, LATER);

    expect(partial).toMatchObject({ status: "authorized", amountArsMinor: 2_000_000 });
    expect(tooMuch).toBeNull();
    // Un reembolso total después de uno parcial anula lo que faltaba.
    expect(rest).toMatchObject({ status: "authorized", amountArsMinor: 4_750_000 });
    expect(await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 1 }, LATER)).toBeNull();
    const notes = await creditNotesOf(db, saleId);
    expect(notes.map((row) => row.amountArsMinor).sort()).toEqual([2_000_000, 4_750_000]);
  });

  test("without an authorized invoice there is no credit note", async () => {
    const notInvoiced = await insertCollectedSale(db);
    const pendingInvoice = await insertCollectedSale(db);
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");
    await invoiceSale(db, issuer, CONFIG, pendingInvoice, NOW);

    for (const saleId of [notInvoiced, pendingInvoice, "00000000-0000-4000-8000-000000000000", "no-es-un-id"]) {
      await expect(creditSale(db, issuer, CONFIG, saleId, {}, at(LATER)), saleId).resolves.toBeNull();
    }
    await expect(creditSale(db, issuer, CONFIG, notInvoiced, { amountArsMinor: 0 }, LATER)).resolves.toBeNull();
    expect((await db.select().from(electronicVouchers)).filter((row) => row.kind === "credit_note")).toEqual([]);
  });

  test("a credit note ARCA could not take stays pending and the retry issues it once", async () => {
    const saleId = await invoicedSale();
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");

    const pending = await creditSale(db, issuer, CONFIG, saleId, {}, at(LATER));

    expect(pending).toMatchObject({ kind: "credit_note", status: "pending" });
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(AFTER_GRACE))).resolves.toBe(1);
    expect(await creditNotesOf(db, saleId)).toEqual([expect.objectContaining({ status: "authorized", number: 1 })]);
    expect([...issuer.authorized.keys()].filter((key) => key.startsWith("credit_note"))).toEqual(["credit_note:1"]);
  });

  test("while a credit note is pending a second request is refused; once it is issued another one can be asked", async () => {
    const saleId = await invoicedSale();
    issuer.nextAuthorizeError = new IssuerUnavailableError("ARCA no respondió.");

    const first = await creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 2_000_000 }, at(LATER));

    expect(first).toMatchObject({ kind: "credit_note", status: "pending", amountArsMinor: 2_000_000 });
    // Un doble clic, o un reembolso total mientras tanto: no se arma otra.
    await expect(creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 1_000_000 }, LATER)).resolves.toBeNull();
    await expect(creditSale(db, issuer, CONFIG, saleId, {}, LATER)).resolves.toBeNull();
    expect(await creditNotesOf(db, saleId)).toHaveLength(1);

    await expect(retryPendingVouchers(db, issuer, CONFIG, at(AFTER_GRACE))).resolves.toBe(1);
    await expect(creditSale(db, issuer, CONFIG, saleId, { amountArsMinor: 1_000_000 }, AFTER_GRACE)).resolves.toMatchObject(
      { status: "authorized", amountArsMinor: 1_000_000 },
    );
  });

  test("a credit note issued at 23:30 of 30/11 in Argentina (02:30 UTC of 1/12) carries 30/11", async () => {
    const nearMidnight = new Date("2026-12-01T02:30:00.000Z");
    const saleId = await insertCollectedSale(db, { paidOn: "2026-11-30" });
    await invoiceSale(db, issuer, CONFIG, saleId, at(nearMidnight));

    const note = await creditSale(db, issuer, CONFIG, saleId, {}, nearMidnight);

    expect(note).toMatchObject({ status: "authorized", issuedOn: "2026-11-30" });
    expect(issuer.authorizeCalls.map((request) => request.date)).toEqual(["2026-11-30", "2026-11-30"]);
  });
});

describe("the credit note of a sale that gave the money back", () => {
  test("a refunded sale gets its invoice and, right after it, its full credit note", async () => {
    const saleId = await insertCollectedSale(db, { status: "refunded" });

    const invoice = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(invoice).toMatchObject({ kind: "invoice", status: "authorized", number: 46 });
    expect(await creditNotesOf(db, saleId)).toEqual([
      expect.objectContaining({ status: "authorized", number: 1, amountArsMinor: 6_750_000, associatedVoucherId: invoice?.id }),
    ]);
    expect(await saleRow(db, saleId)).toMatchObject({ status: "refunded", invoiceStatus: "issued" });
  });

  test("a cancelled sale that was collected is invoiced, and credited as soon as the retry authorizes the invoice", async () => {
    const saleId = await insertCollectedSale(db, { status: "cancelled" });
    issuer.unavailable = true;

    const pending = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(pending).toMatchObject({ kind: "invoice", status: "pending" });
    issuer.unavailable = false;
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(2);
    const rows = await vouchersOf(db, saleId);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "invoice", status: "authorized", number: 46 }),
        expect.objectContaining({ kind: "credit_note", status: "authorized", number: 1, amountArsMinor: 6_750_000 }),
      ]),
    );
  });

  test("a refund that arrives while the invoice is pending: no credit note yet, and the retry issues both", async () => {
    const saleId = await insertCollectedSale(db);
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, saleId, NOW);
    issuer.unavailable = false;
    await db.update(sales).set({ status: "refunded" }).where(eq(sales.id, saleId));

    await expect(creditSale(db, issuer, CONFIG, saleId, {}, NOW)).resolves.toBeNull();
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(2);

    expect(await creditNotesOf(db, saleId)).toEqual([
      expect.objectContaining({ status: "authorized", amountArsMinor: 6_750_000 }),
    ]);
  });

  test("a credit note that fails right after the invoice does not hide the invoice; the next retry issues the note", async () => {
    const saleId = await insertCollectedSale(db, { status: "refunded" });
    await failCreditNoteInserts();

    const invoice = await invoiceSale(db, issuer, CONFIG, saleId, NOW);

    expect(invoice).toMatchObject({ kind: "invoice", status: "authorized", number: 46 });
    expect(await creditNotesOf(db, saleId)).toEqual([]);

    await allowCreditNoteInserts();
    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(1);
    expect(await creditNotesOf(db, saleId)).toEqual([
      expect.objectContaining({ status: "authorized", amountArsMinor: 6_750_000 }),
    ]);
  });

  test("in a retry, a credit note that fails right after its invoice still counts the invoice, and the run goes on", async () => {
    const refunded = await insertCollectedSale(db, { status: "refunded" });
    const paid = await insertCollectedSale(db, { amountMinor: 3_000_000, amountArsMinor: 3_000_000 });
    issuer.unavailable = true;
    await invoiceSale(db, issuer, CONFIG, refunded, NOW);
    await invoiceSale(db, issuer, CONFIG, paid, NOW);
    issuer.unavailable = false;
    await failCreditNoteInserts();

    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(2);

    expect(await vouchersOf(db, refunded)).toEqual([expect.objectContaining({ kind: "invoice", status: "authorized" })]);
    expect(await vouchersOf(db, paid)).toEqual([expect.objectContaining({ kind: "invoice", status: "authorized" })]);
  });

  test("a sale passed to refunded after its invoice gets its credit note from the next retry, only once", async () => {
    const saleId = await invoicedSale();
    await db.update(sales).set({ status: "refunded" }).where(eq(sales.id, saleId));

    await expect(retryPendingVouchers(db, issuer, CONFIG, at(LATER))).resolves.toBe(1);
    await expect(retryPendingVouchers(db, issuer, CONFIG, LATER)).resolves.toBe(0);

    expect(await creditNotesOf(db, saleId)).toEqual([
      expect.objectContaining({ status: "authorized", amountArsMinor: 6_750_000 }),
    ]);
  });
});
