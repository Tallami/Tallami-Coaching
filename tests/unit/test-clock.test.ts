import { afterEach, describe, expect, test, vi } from "vitest";
import { createTestDb } from "../helpers/db";
import { at } from "../helpers/invoicing";

// El reloj de los tests de la facturación (`at`, en `tests/helpers/invoicing.ts`) nunca va semanas adelante del
// real, ni vuelve semanas atrás con una base abierta. PGlite (Postgres en WebAssembly) lee la hora con
// `Date.now()`, que el reloj fingido cambia, y arma sus alarmas internas con `setTimeout`. Una alarma de Postgres
// pedida con un reloj y recalculada con otro, semanas más atrás, dura esas semanas: Node no acepta más de 24,8 días,
// la deja en 1 ms y avisa (`TimeoutOverflowWarning`), una y otra vez mientras siga abierta esa base.

const DAY_MS = 86_400_000;

/** El reloj de verdad, aunque `Date` esté fingido: `performance` no se finge. */
function realNow(): number {
  return performance.timeOrigin + performance.now();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the clock of the invoicing tests", () => {
  test("goes to a day that already passed, or to a few days ahead, and is the clock of `Date`", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const past = new Date("2026-11-13T15:00:00.000-03:00");
    const soon = new Date(realNow() + 2 * DAY_MS);

    expect(at(past)).toBe(past);
    expect(Date.now()).toBe(past.getTime());
    expect(at(soon)).toBe(soon);
    expect(Date.now()).toBe(soon.getTime());
  });

  test("refuses to go weeks ahead of the real one, saying why", () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    expect(() => at(new Date(realNow() + 30 * DAY_MS))).toThrow(/PGlite/);
    expect(() => at(new Date(realNow() + 185 * DAY_MS))).toThrow(/día que ya pasó/);
  });

  test("with a database open, goes back a few days but refuses to go back weeks from the furthest it has been, saying why", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const opened = at(new Date("2026-09-01T12:00:00.000-03:00"));
    await createTestDb();
    const daysFromOpened = (days: number) => new Date(opened.getTime() + days * DAY_MS);

    at(daysFromOpened(-10));
    expect(Date.now()).toBe(daysFromOpened(-10).getTime());
    expect(() => at(daysFromOpened(-30))).toThrow(/PGlite/);

    // Con la base abierta anduvo hasta el día 15: volver a uno 25 días anterior ya es demasiado.
    at(daysFromOpened(15));
    expect(() => at(daysFromOpened(-10))).toThrow(/createTestDb\(\)/);
    expect(Date.now()).toBe(daysFromOpened(15).getTime());
    expect(at(opened)).toBe(opened);
  });

  // Va último: desde acá, este archivo tiene una base abierta con el reloj de verdad.
  test("refuses to move with a database opened on the real clock, which is further every day: the clock goes first", async () => {
    await createTestDb();
    vi.useFakeTimers({ toFake: ["Date"] });

    expect(() => at(new Date(realNow() - DAY_MS))).toThrow(/createTestDb\(\)/);
  });
});
