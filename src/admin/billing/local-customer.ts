// A qué alumnos el panel les emite la Factura C: los de Argentina y los que no tienen país cargado. Los del
// exterior llevan Factura E, que se hace en ARCA y se anota a mano. Una sola regla para la base y para la pantalla.

/** El país de los alumnos que reciben Factura C. */
export const LOCAL_COUNTRY = "AR";

/** ¿Es un alumno de Argentina o sin país? */
export function isLocalCustomer(country: string | null): boolean {
  return country === null || country === LOCAL_COUNTRY;
}
