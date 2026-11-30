import { afterEach, describe, expect, test, vi } from "vitest";
import { at } from "../helpers/invoicing";

// El reloj de los tests de la facturación (`at`, en `tests/helpers/invoicing.ts`) nunca va semanas adelante del
// real. PGlite (Postgres en WebAssembly) lee la hora con `Date.now()`, que el reloj fingido cambia, y arma sus
// alarmas internas con `setTimeout`. Con el reloj meses adelante, una alarma de Postgres pedida en ese momento y
// recalculada después con el reloj de verdad dura meses: Node no acepta más de 24,8 días, la deja en 1 ms y avisa
// (`TimeoutOverflowWarning`), una y otra vez mientras siga abierta esa base.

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
});
