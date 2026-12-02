import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Db } from "@/db/client";
import { handleDailyRequest, type DailyResult } from "@/invoicing/daily";
import {
  ADMIN_APP_DIR,
  EXEMPT_ADMIN_DIRS,
  analyzeGuards,
  listAdminEntryFiles,
} from "../helpers/admin-guards";

// La protección real del panel es `requireAdmin()` en cada página, cada acción del
// servidor y cada descarga (el `proxy` es solo un filtro previo). Estos tests la
// cuidan para TODO lo que hay en `src/app/admin`, también lo que se agregue después:
// leen el código fuente y exigen que cada función que expone un archivo del panel
// empiece con `await requireAdmin();`, o sea antes de cualquier acceso a la base.
//
// La ruta de la tarea diaria (`/api/cron/diario`) no es del panel: la pide el cron de
// Vercel, sin sesión. Su puerta es el secreto `CRON_SECRET`, y se prueba al final.

// El `timingSafeEqual` de verdad, espiado: así se ve qué compara la ruta de la tarea diaria.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

const IMPORT = 'import { requireAdmin } from "@/admin/auth/require-admin";\nimport { getDb } from "@/db/client";\n';
const USE_SERVER = '"use server";\n';

function readAdminFile(file: string): string {
  return readFileSync(path.join(ADMIN_APP_DIR, file), "utf8");
}

function analyze(source: string, fileName = "page.tsx") {
  return analyzeGuards(source, fileName);
}

describe("analyzeGuards", () => {
  test("accepts a page, an action and a route that start by checking the session", () => {
    expect(
      analyze(`${IMPORT}
        export const metadata = { title: "Ventas" };
        export default async function SalesPage() {
          await requireAdmin();
          const db = await getDb();
          return db;
        }`),
    ).toEqual([]);

    expect(
      analyze(`"use server";\n${IMPORT}
        export async function saveAction(formData: FormData) {
          await requireAdmin();
          return getDb();
        }
        export const otherAction = async () => {
          await requireAdmin();
        };`, "actions.ts"),
    ).toEqual([]);

    expect(
      analyze(`${IMPORT}
        export async function GET(request: Request) {
          await requireAdmin();
          return new Response(String(await getDb()));
        }`, "route.ts"),
    ).toEqual([]);
  });

  test("lets a function-level directive come before the check", () => {
    expect(
      analyze(`${IMPORT}
        export async function saveAction() {
          "use server";
          await requireAdmin();
        }`, "actions.ts"),
    ).toEqual([]);
  });

  test("flags a page that opens the database before checking the session", () => {
    const problems = analyze(`${IMPORT}
      export default async function SalesPage() {
        const db = await getDb();
        await requireAdmin();
        return db;
      }`);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({ entry: "default" });
  });

  test("flags a page that never checks the session", () => {
    expect(analyze(`${IMPORT}
      export default async function SalesPage() {
        return getDb();
      }`)).toHaveLength(1);
  });

  test("names the unguarded export among several actions", () => {
    const problems = analyze(`"use server";\n${IMPORT}
      export async function guarded() { await requireAdmin(); }
      export async function forgotten() { return getDb(); }
      export const forgottenToo = async () => getDb();`, "actions.ts");

    expect(problems.map((problem) => problem.entry)).toEqual(["forgotten", "forgottenToo"]);
  });

  test("flags a route handler that checks late, in a branch or in a nested function", () => {
    const late = analyze(`${IMPORT}
      export async function GET() {
        const rows = await getDb();
        await requireAdmin();
        return Response.json(rows);
      }`, "route.ts");
    const branch = analyze(`${IMPORT}
      export async function POST(request: Request) {
        if (request.method === "POST") await requireAdmin();
        return Response.json(await getDb());
      }`, "route.ts");
    const nested = analyze(`${IMPORT}
      export async function DELETE() {
        const check = async () => { await requireAdmin(); };
        return Response.json(await getDb());
      }`, "route.ts");

    expect(late).toHaveLength(1);
    expect(branch).toHaveLength(1);
    expect(nested).toHaveLength(1);
  });

  test("flags a check that is not awaited or takes the wrong shape", () => {
    expect(analyze(`${IMPORT}
      export default async function Page() { requireAdmin(); return getDb(); }`)).toHaveLength(1);
    expect(analyze(`${IMPORT}
      export default async function Page() { void requireAdmin(); return getDb(); }`)).toHaveLength(1);
    expect(analyze(`${IMPORT}
      export default function Page() { return null; }`)).toHaveLength(1);
  });

  test("follows an export written apart from the declaration", () => {
    const bad = analyze(`${IMPORT}
      async function Page() { return getDb(); }
      export default Page;`);
    const good = analyze(`${IMPORT}
      async function Page() { await requireAdmin(); return getDb(); }
      export default Page;`);
    const list = analyze(`${IMPORT}
      async function a() { await requireAdmin(); }
      async function b() { return getDb(); }
      export { a, b as renamed };`, "actions.ts");

    expect(bad).toHaveLength(1);
    expect(good).toEqual([]);
    expect(list.map((problem) => problem.entry)).toEqual(["renamed"]);
  });

  test("flags what it cannot read instead of letting it through", () => {
    // Un manejador envuelto en otra función, un export desde otro archivo, una expresión.
    expect(analyze(`${IMPORT}
      export const GET = withSomething(async () => getDb());`, "route.ts")).toHaveLength(1);
    expect(analyze(`${IMPORT}
      export { GET } from "./otra-ruta";`, "route.ts")).toHaveLength(1);
    expect(analyze(`${IMPORT}
      export default wrap(Page);`)).toHaveLength(1);
    expect(analyze(`${IMPORT}
      export const handler = async () => getDb();`, "actions.ts")).toHaveLength(1);
  });

  describe("in an actions file that also has a guarded action, nothing unreadable gets through", () => {
    /** Un archivo de acciones con una acción en regla y, además, lo que se prueba. */
    function actions(extra: string, fileName = "actions.ts") {
      return analyze(`"use server";
        ${IMPORT}
        import { wipeAll } from "@/admin/x";
        export async function saved() { await requireAdmin(); }
        ${extra}`, fileName);
    }

    test.each([
      ["a function imported and exported by name", "export { wipeAll };"],
      ["a function imported and exported under another name", "export { wipeAll as wipe };"],
      ["an imported function as the default export", "export default wipeAll;"],
      ["an imported function exported as the default by name", "export { wipeAll as default };"],
      ["an identifier as the initializer", "export const wipe = wipeAll;"],
      ["a destructured export", "export const { wipe } = { wipe: wipeAll };"],
      ["a call", "export const wipe = guarded(wipeAll);"],
      ["data", "export const limit = 10;"],
      ["a let without a value", "export let wipe;"],
      ["a class", "export class Wiper {}"],
      ["a default class", "export default class {}"],
      ["a re-export of everything", 'export * from "@/admin/x";'],
      ["a namespace re-export", 'export * as x from "@/admin/x";'],
      ["a name that is not defined in the file", "export { nowhere };"],
    ])("flags %s", (_label, extra) => {
      expect(actions(extra), extra).not.toEqual([]);
    });

    test("names the export it could not read, and leaves the guarded action alone", () => {
      const problems = actions("export const wipe = wipeAll;");

      expect(problems.map((problem) => problem.entry)).toEqual(["wipe"]);
    });

    test("sees through parentheses and type assertions around a function", () => {
      const unguarded = [
        "export const a = (async () => { await getDb(); });",
        "export const b = ((async () => { await getDb(); }));",
        "export const c = (async () => { await getDb(); }) as () => Promise<void>;",
        "export const d = (async () => { await getDb(); }) satisfies () => Promise<void>;",
        "export const e = (async () => { await getDb(); })!;",
        "export const f = <() => Promise<void>>(async () => { await getDb(); });",
      ];
      for (const extra of unguarded) {
        expect(actions(extra).map((problem) => problem.entry), extra).toHaveLength(1);
      }

      const guarded = [
        "export const a = (async () => { await requireAdmin(); });",
        "export const c = (async () => { await requireAdmin(); }) as () => Promise<void>;",
        "export const d = (async () => { await requireAdmin(); }) satisfies () => Promise<void>;",
        "const g = (async () => { await requireAdmin(); }); export { g };",
        "const h = (async () => { await requireAdmin(); }); export default h;",
        "export default (async () => { await requireAdmin(); });",
      ];
      for (const extra of guarded) {
        expect(actions(extra), extra).toEqual([]);
      }
    });

    test("an unguarded local function exported in a list or as the default is still flagged by name", () => {
      expect(actions("async function a() { await getDb(); } export { a };").map((p) => p.entry)).toEqual(["a"]);
      expect(actions("async function a() { await getDb(); } export default a;").map((p) => p.entry)).toEqual(["default"]);
      expect(actions("export default (async () => { await getDb(); });").map((p) => p.entry)).toEqual(["default"]);
    });

    test("a type-only export is not code and does not count", () => {
      expect(actions("type Result = { ok: boolean }; export type { Result }; export type Other = string; export interface Shape { a: 1 }")).toEqual([]);
      expect(actions("type Result = { ok: boolean }; export { type Result };")).toEqual([]);
    });

    test("the same rules hold in any file that starts with use server, whatever it is called", () => {
      expect(actions("export const wipe = wipeAll;", "guardadas.ts")).not.toEqual([]);
      expect(actions("export { wipeAll };", "ventas-actions.ts")).not.toEqual([]);
    });
  });

  describe("in pages and routes only data and the config exports are allowed besides the functions", () => {
    test("a page can export plain data and the config of Next", () => {
      expect(
        analyze(`${IMPORT}
          export const metadata = { title: "Ventas" };
          export const revalidate = 60;
          export const dynamic = "force-dynamic";
          export const maxDuration = 30;
          export const LABEL = "texto";
          export const LIMITS = [1, 2, 3];
          export const NEGATIVE = -1;
          export const FLAG = true;
          export const NOTHING = null;
          export default async function Page() { await requireAdmin(); }`),
      ).toEqual([]);
      expect(
        analyze(`${IMPORT}
          const metadata = { title: "Ventas" };
          export { metadata };
          export default async function Page() { await requireAdmin(); }`),
      ).toEqual([]);
    });

    test.each([
      ["an identifier", "export const wipe = wipeAll;"],
      ["a named export of something that is not a function of the file", 'import { wipeAll } from "@/admin/x"; export { wipeAll };'],
      ["a class", "export class Wiper {}"],
      ["a default class", "export default class {}"],
      ["a call that is not a Next config", "export const wipe = guarded(wipeAll);"],
    ])("flags %s", (_label, extra) => {
      const problems = analyze(`${IMPORT}
        import { wipeAll } from "@/admin/x";
        export default async function Page() { await requireAdmin(); }
        ${extra}`);

      expect(problems, extra).not.toEqual([]);
    });

    test("a route handler written as a parenthesized arrow is read, and flagged when it does not guard", () => {
      expect(analyze(`${IMPORT}
        export const GET = (async () => Response.json(await getDb()));`, "route.ts")).toHaveLength(1);
      expect(analyze(`${IMPORT}
        export const GET = (async () => { await requireAdmin(); return Response.json(await getDb()); });`, "route.ts")).toEqual([]);
    });
  });

  describe("what hides a function from the reader of exports", () => {
    test.each([
      ["a namespace exported in an actions file", "actions.ts", USE_SERVER, "export namespace Tools { export async function wipe() { await getDb(); } }"],
      ["a namespace exported in a page", "page.tsx", "", "export namespace Tools { export const wipe = async () => getDb(); }"],
      ["a namespace exported in a route", "route.ts", "", "export namespace Tools { export const GET = async () => getDb(); }"],
      ["an exported import alias in an actions file", "actions.ts", USE_SERVER, "export import wipe = Other.wipe;"],
      ["an exported import alias in a page", "page.tsx", "", "export import wipe = Other.wipe;"],
    ])("flags %s", (_label, fileName, directive, extra) => {
      const problems = analyze(`${directive}${IMPORT}
        export default async function Page() { await requireAdmin(); }
        export async function saved() { await requireAdmin(); }
        ${extra}`, fileName);

      expect(problems, extra).not.toEqual([]);
    });

    test("a namespace that is not exported, or a type-only one, is not an entry point", () => {
      expect(
        analyze(`${IMPORT}
          namespace Local { export const x = 1; }
          declare namespace Types { type A = string }
          export default async function Page() { await requireAdmin(); return Local.x; }`),
      ).toEqual([]);
    });
  });

  describe("a function with its own use server inside a page is a public action too", () => {
    test("flags an inline action in a page that does not check the session first", () => {
      const problems = analyze(`${IMPORT}
        export default async function Page() {
          await requireAdmin();
          async function wipe() {
            "use server";
            await getDb();
          }
          return wipe;
        }`);

      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatchObject({ entry: "wipe" });
    });

    test.each([
      ["an arrow function", "const wipe = async () => { \"use server\"; await getDb(); }; return wipe;"],
      ["a function expression", "const wipe = async function () { \"use server\"; await getDb(); }; return wipe;"],
      ["a parenthesized arrow", "const wipe = (async () => { \"use server\"; await getDb(); }); return wipe;"],
      ["an action inside another function", "function inner() { return async () => { \"use server\"; await getDb(); }; } return inner;"],
      ["an action passed straight to a form", "return form({ action: async () => { \"use server\"; await getDb(); } });"],
      ["a check that comes after the first statement", "async function wipe() { \"use server\"; await getDb(); await requireAdmin(); } return wipe;"],
      ["a check that is not awaited", "async function wipe() { \"use server\"; requireAdmin(); await getDb(); } return wipe;"],
    ])("flags %s", (_label, body) => {
      const problems = analyze(`${IMPORT}
        export default async function Page() {
          await requireAdmin();
          ${body}
        }`);

      expect(problems, body).toHaveLength(1);
    });

    test("accepts inline actions that start with the check, whatever the shape", () => {
      expect(
        analyze(`${IMPORT}
          export default async function Page() {
            await requireAdmin();
            async function a() { "use server"; await requireAdmin(); await getDb(); }
            const b = async () => { "use server"; await requireAdmin(); };
            return [a, b];
          }`),
      ).toEqual([]);
    });

    test("ignores an ordinary function inside the page and one that only mentions the directive", () => {
      expect(
        analyze(`${IMPORT}
          export default async function Page() {
            await requireAdmin();
            const helper = async () => { await getDb(); };
            const label = "use server";
            return [helper, label];
          }`),
      ).toEqual([]);
    });

    test("an inline action is also flagged in a route and in an actions file", () => {
      expect(
        analyze(`${IMPORT}
          export async function GET() {
            await requireAdmin();
            const wipe = async () => { "use server"; await getDb(); };
            return Response.json(wipe);
          }`, "route.ts"),
      ).toHaveLength(1);
      expect(
        analyze(`"use server";
${IMPORT}
          export async function saved() {
            await requireAdmin();
            const wipe = async () => { "use server"; await getDb(); };
            return wipe;
          }`, "actions.ts"),
      ).toHaveLength(1);
    });
  });

  test("flags a page that exposes nothing at all", () => {
    expect(analyze(`${IMPORT}
      export const metadata = {};`)).toHaveLength(1);
  });

  test("does not trust a requireAdmin that does not come from the real module", () => {
    expect(
      analyze(`import { getDb } from "@/db/client";
        async function requireAdmin() {}
        export default async function Page() { await requireAdmin(); return getDb(); }`),
    ).toEqual([{ entry: "(archivo)", reason: expect.stringContaining("no importa") }]);
    expect(
      analyze(`import { requireAdmin } from "./mi-guarda";
        import { getDb } from "@/db/client";
        export default async function Page() { await requireAdmin(); return getDb(); }`),
    ).toEqual([{ entry: "(archivo)", reason: expect.stringContaining("no importa") }]);
    expect(
      analyze(`import { requireAdmin as guard } from "@/admin/auth/require-admin";
        export default async function Page() { await guard(); }`),
    ).not.toEqual([]);
  });

  test("ignores exports that are not functions, like the metadata", () => {
    expect(
      analyze(`${IMPORT}
        export const metadata = { title: "Ventas" };
        export const dynamic = "force-dynamic";
        export default async function Page() { await requireAdmin(); }`),
    ).toEqual([]);
  });
});

describe("the files of src/app/admin", () => {
  const files = listAdminEntryFiles();

  test("finds the pages, actions and routes of the panel, and leaves out only the doors", () => {
    expect(files).toEqual(
      expect.arrayContaining([
        "page.tsx",
        "actions.ts",
        "alumnos/page.tsx",
        "alumnos/actions.ts",
        "alumnos/[id]/page.tsx",
        "alumnos/[id]/portal-actions.ts",
        "alumnos/nuevo/page.tsx",
        "configuracion/page.tsx",
        "configuracion/actions.ts",
        "configuracion/seguridad/page.tsx",
        "configuracion/seguridad/actions.ts",
        "mensajes/page.tsx",
        "mensajes/actions.ts",
        "mensajes/[customerId]/page.tsx",
        "facturacion/page.tsx",
        "facturacion/actions.ts",
        "facturacion/comprobantes-actions.ts",
        "facturacion/exportar/route.ts",
        "facturacion/comprobantes/[id]/route.ts",
        "servicios/page.tsx",
        "ventas/page.tsx",
        "ventas/actions.ts",
        "ventas/[id]/page.tsx",
        "ventas/nueva/page.tsx",
        "ventas/exportar/route.ts",
      ]),
    );
    for (const door of EXEMPT_ADMIN_DIRS) {
      expect(files.some((file) => file.startsWith(`${door}/`)), door).toBe(false);
    }
    expect([...EXEMPT_ADMIN_DIRS].sort()).toEqual(["login", "setup"]);
  });

  test.each(listAdminEntryFiles())("%s checks the session before anything else", (file) => {
    expect(analyze(readAdminFile(file), file), file).toEqual([]);
  });
});

describe("the route of the daily task is not of the panel: its door is the secret of the cron", () => {
  const SECRET = "secreto-de-la-tarea-diaria-de-prueba-123";
  const CRON_URL = "https://tallami.example/api/cron/diario";
  const NOW = new Date("2026-12-01T09:00:00.000-03:00");
  const FAKE_DB = { base: "de prueba" } as unknown as Db;
  const ROUTE_FILE = path.join(process.cwd(), "src", "app", "api", "cron", "diario", "route.ts");

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  /** Un pedido como el del cron de Vercel: `Authorization: Bearer <CRON_SECRET>` (o lo que se pase). */
  function cronRequest(authorization: string | null): Request {
    return new Request(CRON_URL, { headers: authorization === null ? {} : { authorization } });
  }

  function cronDeps() {
    const getDb = vi.fn(async () => FAKE_DB);
    const run = vi.fn<(db: Db, now: Date) => Promise<DailyResult>>(async () => ({ retried: 2, reminders: 1 }));
    return { getDb, run, deps: { getDb, run, now: () => NOW } };
  }

  test("lives outside src/app/admin, where requireAdmin is not its guard", () => {
    expect(existsSync(ROUTE_FILE)).toBe(true);
    expect(listAdminEntryFiles().filter((file) => file.includes("cron"))).toEqual([]);
  });

  test.each(["", "   "])("without CRON_SECRET configured (%j) it is a 503: nothing opens and nothing runs", async (secret) => {
    vi.stubEnv("CRON_SECRET", secret);
    const { getDb, run, deps } = cronDeps();

    const response = await handleDailyRequest(cronRequest(`Bearer ${SECRET}`), deps);

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "not_configured" });
    expect(getDb).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  test.each([
    ["no Authorization header", null],
    ["another secret", "Bearer otro-secreto-cualquiera"],
    ["the secret without Bearer", SECRET],
    ["another scheme", `Basic ${SECRET}`],
    ["the secret with something more", `Bearer ${SECRET}x`],
    ["half of the secret", `Bearer ${SECRET.slice(0, 12)}`],
  ])("with %s it is a 401 that opens nothing and runs nothing", async (_name, authorization) => {
    vi.stubEnv("CRON_SECRET", SECRET);
    const { getDb, run, deps } = cronDeps();

    const response = await handleDailyRequest(cronRequest(authorization), deps);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(getDb).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  test("with the right secret it is a 200 that runs the daily jobs once, with the database and the clock", async () => {
    vi.stubEnv("CRON_SECRET", SECRET);
    const { getDb, run, deps } = cronDeps();

    const response = await handleDailyRequest(cronRequest(`Bearer ${SECRET}`), deps);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ retried: 2, reminders: 1 });
    expect(getDb).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(FAKE_DB, NOW);
  });

  test("compares in constant time: always two SHA-256 digests of 32 bytes, whatever arrives", async () => {
    vi.stubEnv("CRON_SECRET", SECRET);
    const { deps } = cronDeps();
    vi.mocked(timingSafeEqual).mockClear();

    for (const authorization of [null, "Bearer x", `Bearer ${SECRET}`, `Bearer ${SECRET.repeat(20)}`]) {
      await handleDailyRequest(cronRequest(authorization), deps);
    }

    const calls = vi.mocked(timingSafeEqual).mock.calls;
    expect(calls).toHaveLength(4);
    for (const [received, expected] of calls) {
      expect(received.byteLength).toBe(32);
      expect(expected.byteLength).toBe(32);
    }
  });

  test("a database that does not open is a 500 that says nothing of the error, and nothing runs", async () => {
    vi.stubEnv("CRON_SECRET", SECRET);
    const { run, deps } = cronDeps();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await handleDailyRequest(cronRequest(`Bearer ${SECRET}`), {
      ...deps,
      getDb: async () => {
        throw new Error("postgres://usuario:clave@host/base no responde");
      },
    });

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("clave");
    expect(run).not.toHaveBeenCalled();
    expect(logged.mock.calls.flat().map(String).join("\n")).not.toContain("clave@host");
  });

  test("no answer carries the secret", async () => {
    const { deps } = cronDeps();
    const bodies: string[] = [];
    vi.stubEnv("CRON_SECRET", SECRET);
    for (const authorization of [null, "Bearer otro", `Bearer ${SECRET}`]) {
      bodies.push(await (await handleDailyRequest(cronRequest(authorization), deps)).text());
    }
    vi.stubEnv("CRON_SECRET", "");
    bodies.push(await (await handleDailyRequest(cronRequest(`Bearer ${SECRET}`), deps)).text());

    expect(bodies).toHaveLength(4);
    for (const body of bodies) expect(body).not.toContain(SECRET);
  });

  test("GET /api/cron/diario waits for a real request and then hands it to the handler, with the database", async () => {
    vi.resetModules();
    const order: string[] = [];
    const handler = vi.fn(async () => {
      order.push("handler");
      return new Response(null, { status: 200 });
    });
    vi.doMock("@/invoicing/daily", () => ({ handleDailyRequest: handler }));
    vi.doMock("next/server", async (importOriginal) => ({
      ...(await importOriginal<typeof import("next/server")>()),
      connection: vi.fn(async () => {
        order.push("connection");
      }),
    }));
    try {
      const { GET } = await import("@/app/api/cron/diario/route");
      const { getDb } = await import("@/db/client");
      const request = new Request(CRON_URL);

      const response = await GET(request);

      expect(response.status).toBe(200);
      expect(order).toEqual(["connection", "handler"]);
      expect(handler).toHaveBeenCalledWith(request, { getDb });
    } finally {
      vi.doUnmock("@/invoicing/daily");
      vi.doUnmock("next/server");
      vi.resetModules();
    }
  });
});
