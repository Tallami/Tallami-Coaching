// Las ventas que nacen de un pago de prueba de Mercado Pago (`live_mode: false`). Va aparte de `apply.ts` para que
// el panel pueda reconocerlas sin traer todo lo que arma una venta.

/** La nota de una venta que nace de un pago de prueba: queda «No requiere factura» y nunca se factura. */
export const TEST_PAYMENT_NOTE = "Pago de prueba de Mercado Pago: no se factura.";

/** Lo que dice el panel cuando alguien quiere volver a pendiente la venta de un pago de prueba. */
export const TEST_PAYMENT_SALE_MESSAGE = "Esta venta es de un pago de prueba de Mercado Pago: no se factura.";

/** ¿Las notas de la venta dicen que nació de un pago de prueba? Esa venta no se vuelve a pendiente. */
export function isTestPaymentSale(notes: string | null | undefined): boolean {
  return typeof notes === "string" && notes.includes(TEST_PAYMENT_NOTE);
}
