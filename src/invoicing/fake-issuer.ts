// El emisor falso, para los e2e y el desarrollo: pide los comprobantes al servidor falso de esta máquina en
// vez de a ARCA. Solo se arma con `ARCA_ENVIRONMENT=local` (que no vale en Vercel) y con una dirección de
// esta máquina (127.0.0.1, ::1 o localhost): ninguna configuración lo deja hablar con otro lado, y no sigue
// redirecciones. No conoce el certificado ni la clave.
//
// El contrato con el servidor falso, en JSON. `{base}` es `ARCA_FAKE_URL` sin barra final (por ejemplo
// `http://127.0.0.1:3111/arca`); los días van "AAAA-MM-DD", los importes en centavos de peso y `kind` es
// `invoice` (Factura C) o `credit_note` (Nota de Crédito C):
//
//   GET  {base}/last?kind={kind}
//        200 { "number": 45 }                         el último número autorizado de ese tipo (0 si no hay)
//
//   POST {base}/vouchers                              Content-Type: application/json; el cuerpo es el
//        { "kind", "number", "date", "amountArsMinor",  `VoucherRequest` tal cual (`associated` solo en
//          "serviceFrom", "serviceTo", "paymentDue",    una nota de crédito)
//          "associated"?: { "kind": "invoice", "number", "date" } }
//        200 { "number": 46, "cae": "75157992335329", "caeDueOn": "2026-11-23" }   autorizado
//        422 { "codes": ["10016"], "message": "…" }                               rechazado
//
//   GET  {base}/vouchers/{kind}/{number}
//        200 { "number", "date", "amountArsMinor", "cae", "caeDueOn" }   autorizado (`number` es el pedido)
//        404                                                              no existe
//
// Cualquier otra respuesta, un JSON sin esa forma, la red caída o más de 10 segundos sin respuesta es
// `IssuerUnavailableError`: el comprobante queda pendiente y se reintenta.

import { z } from "zod";
import { isLoopbackUrl } from "./config";
import { IssuerRejectedError, IssuerUnavailableError } from "./errors";
import type { AuthorizedVoucher, FoundVoucher, VoucherIssuer, VoucherKind, VoucherRequest } from "./issuer";

/** Lo máximo que se espera al servidor falso en cada pedido. */
const REQUEST_TIMEOUT_MS = 10_000;
const HTTP_UNPROCESSABLE = 422;
const HTTP_NOT_FOUND = 404;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const lastSchema = z.object({ number: z.number().int().nonnegative() });
const authorizedSchema = z.object({
  number: z.number().int().positive(),
  cae: z.string().min(1).max(40),
  caeDueOn: day,
});
const foundSchema = authorizedSchema.extend({ date: day, amountArsMinor: z.number().int().positive() });
const rejectedSchema = z.object({ codes: z.array(z.string().max(20)).max(20), message: z.string().max(500) });

async function jsonOf(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export class FakeIssuer implements VoucherIssuer {
  private readonly base: string;

  constructor(baseUrl: string) {
    if (!isLoopbackUrl(baseUrl)) {
      throw new Error("El emisor falso solo habla con esta máquina (127.0.0.1, ::1 o localhost).");
    }
    this.base = baseUrl.replace(/\/+$/, "");
  }

  async lastNumber(kind: VoucherKind): Promise<number> {
    const response = await this.send(`/last?kind=${encodeURIComponent(kind)}`);
    return (await this.read(response, lastSchema)).number;
  }

  async authorize(request: VoucherRequest): Promise<AuthorizedVoucher> {
    const response = await this.send("/vouchers", { method: "POST", body: JSON.stringify(request) });
    return this.read(response, authorizedSchema);
  }

  async find(kind: VoucherKind, number: number): Promise<FoundVoucher | null> {
    const response = await this.send(`/vouchers/${encodeURIComponent(kind)}/${encodeURIComponent(number)}`);
    if (response.status === HTTP_NOT_FOUND) return null;
    const found = await this.read(response, foundSchema);
    // Otro número no es el comprobante pedido: es una respuesta que no se entiende, no "no existe".
    if (found.number !== number) throw new IssuerUnavailableError("El servidor falso contestó otro comprobante.");
    return found;
  }

  private async send(path: string, init: { method?: string; body?: string } = {}): Promise<Response> {
    try {
      return await fetch(`${this.base}${path}`, {
        ...init,
        headers: init.body === undefined ? undefined : { "Content-Type": "application/json" },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new IssuerUnavailableError(
        `El servidor falso de ARCA no respondió (${error instanceof Error ? error.name : typeof error}).`,
      );
    }
  }

  private async read<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    if (response.status === HTTP_UNPROCESSABLE) {
      const rejected = rejectedSchema.safeParse(await jsonOf(response));
      if (rejected.success) throw new IssuerRejectedError(rejected.data.codes, rejected.data.message);
    }
    if (!response.ok) throw new IssuerUnavailableError(`El servidor falso de ARCA respondió ${response.status}.`);
    const parsed = schema.safeParse(await jsonOf(response));
    if (!parsed.success) throw new IssuerUnavailableError("El servidor falso de ARCA contestó algo ilegible.");
    return parsed.data;
  }
}
