// Los textos que la norma argentina fija con sus palabras: se muestran igual en los tres idiomas
// (los de los dos botones, "BOTÓN DE ARREPENTIMIENTO" y "BOTÓN DE BAJA DE SERVICIO", viven en
// `messages/*.json`, en `Footer`). Son constantes, y no mensajes, para que un componente sin
// traducciones (el precio) también los use.

/** El link a los términos que exige la Ley de Defensa del Consumidor, en la portada y en el pie. */
export const ADHESION_LABEL = "Contratos de adhesión - Ley N° 24.240 de Defensa del Consumidor";

/** Va debajo de cada precio en pesos, con el mismo monto: una Factura C no suma IVA. */
export const TAX_FREE_LABEL = "PRECIO SIN IMPUESTOS NACIONALES";
