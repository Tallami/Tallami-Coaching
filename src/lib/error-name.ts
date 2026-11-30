/**
 * Lo que un log dice de un error: su nombre (`TypeError`, `IssuerRejectedError`), o el tipo de lo que se tiró si
 * no es un error. Nunca el mensaje: puede traer una dirección de la base, un email o un secreto.
 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
