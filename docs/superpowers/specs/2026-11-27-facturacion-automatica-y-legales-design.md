# Facturación automática y textos legales

Fecha: 27 de noviembre de 2026. Sale de un pedido de Tallami ("no voy a facturar una por una cada cosa, lo que quiero hacer es facturar todo junto 1 vez al mes"; "no voy a contratar a un abogado… investigá al máximo todo lo que sea necesario y hagámoslo") y de la investigación que lo respondió: `reports/Facturación mensual y requisitos legales.md` (fuera de git; resumen en la memoria del proyecto). Salvo lo que figura en "Lo que decidió Tallami", todo es **decisión del diseñador**.

## Para qué

ARCA no permite una factura por mes para muchos consumidores: desde la RG 5866/2026 (vigente desde el 1/7/2026) un servicio se factura el día en que se cobra, y la RG 4291 (art. 9) deja pedir la autorización de una factura de servicios hasta 10 días corridos antes o después de su fecha. Lo que Tallami quiere de fondo, no tipear facturas, se logra mejor si el sitio pide cada Factura C a ARCA en el momento en que Mercado Pago aprueba el pago. Además, la investigación marcó textos y avisos del sitio que conviene corregir sin agregar fricción a quien compra.

## Lo que decidió Tallami (27/11/2026)

1. Facturación **automática y gratis**: el sitio emite cada Factura C por el servicio web de ARCA y la Nota de Crédito C cuando se reembolsa. Él hace una sola vez el trámite en ARCA.
2. **No mostrar** en el sitio su nombre, CUIT, domicilio ni email, y asumir el riesgo; por lo mismo, sin QR de Data Fiscal ni domicilio en la privacidad.
3. Brasil: "no tenemos que hacernos cargo de nada de las leyes de Brasil"; por ahora un brasileño paga por PayPal; "ponemos nuestros medios de pago, el que puede pagar paga".
4. Menores: **sacar la casilla de adulto** del checkout; "no podemos controlar quién paga ni su edad".
5. Datos en la factura: "No quiero dar ningún dato mío al comprador, solo factura si la exige… al ser una persona pública". La factura se emite igual en ARCA, pero el comprador **no la recibe salvo que la pida**. Tallami sabe que ARCA pide entregarla y lo asume.

## Objetivos

1. Cada pago aprobado de Mercado Pago (servicios y links de Temporada Pro) tiene su Factura C autorizada por ARCA sin que Tallami haga nada; cada reembolso total, su Nota de Crédito C.
2. En el panel, Tallami ve qué se facturó, qué falló y qué le queda a mano, y resuelve cada caso con un clic.
3. Si un comprador exige su factura, Tallami se la comparte en el portal con un clic, sin dar su email ni otro dato.
4. El sitio corrige lo que la investigación marcó y no agrega pasos a quien compra.

## No objetivos

- Factura E automática (servicio WSFEX de ARCA). Las ventas al exterior (PayPal, cripto) siguen facturándose a mano en ARCA y se anotan en el panel como hoy.
- Cobrar por PayPal desde el sitio.
- Reembolsar por la API de Mercado Pago: los reembolsos se siguen haciendo en Mercado Pago; el sitio emite la nota de crédito.
- Todo lo que Tallami descartó: datos del vendedor y QR en el sitio, filtro por país, adaptación a la ley de Brasil, flujo de adultos o de menores.
- Casilla de consentimiento para guardar datos fuera del país (decisión del diseñador: Tallami rechazó sumar casillas; la privacidad lo sigue informando).

## Lo que sería un fracaso aunque funcione

- Dos facturas para una misma venta, por un aviso repetido, un reintento o un corte a mitad de camino.
- Una venta cobrada sin factura y sin que el panel lo muestre.
- El certificado o la clave privada de ARCA en el repositorio, en un log, en la base o en el navegador.
- Facturar en dólares, facturar el neto después de la comisión, o una fecha que ARCA rechaza.
- Que una falla de ARCA rompa el aviso de pago, la venta o el email de compra.
- Que un alumno pueda bajar la factura de otro, o la suya sin que Tallami la haya compartido.
- Que un email, una pantalla del portal o un texto del sitio le muestre al comprador el CUIT, el domicilio o el email de Tallami.
- Que un test hable con ARCA de verdad.
- Que la portada o las páginas públicas dejen de ser estáticas.

## Decisiones

### Qué se factura y cómo

- **Automáticas:** las ventas que nacen de un pedido de Mercado Pago. Factura C (código 11), concepto "Servicios" (2), receptor "Consumidor Final" sin documento (tipo 99, número 0) con condición de IVA "Consumidor Final" (5), que ARCA exige desde el 1/12/2026 (RG 5616). Importe: el total cobrado en pesos, bruto. Fecha del comprobante, del servicio (desde y hasta) y del vencimiento del pago: el día de aprobación del pago, en hora de Argentina.
- **Fuera de término:** si se emite más de 10 días después del cobro, la fecha es la del día de emisión y el panel la marca "fuera de término".
- **Una venta, una factura.** Las emisiones van de a una, con un bloqueo en la base que ordena la numeración. Antes de pedirla se anota el intento; si un proceso se corta después de que ARCA autorizó, el siguiente intento consulta el último comprobante autorizado y, si coincide con el intento anotado (tipo, punto de venta, importe y fecha), lo adopta en vez de emitir otro.
- **Cuándo:** apenas se crea la venta, después de contestarle a Mercado Pago (nunca dentro de la transacción del aviso). Si falla, se reintenta en el próximo aviso de pago, en la tarea diaria y con el botón "Reintentar" del panel. Una falla nunca hace fallar el aviso ni la venta.
- **Notas de crédito:** reembolso total de una venta con factura electrónica, por aviso de Mercado Pago o porque Tallami la pasa a "Reembolsada" o "Cancelada", emite sola una Nota de Crédito C (código 13) por el total, asociada a la factura. Una venta que llega ya reembolsada (el primer aviso es el reembolso) lleva factura y nota de crédito. Un reembolso parcial y un contracargo no emiten solos: el panel avisa y ofrece "Emitir nota de crédito" (por el monto que escribe Tallami, o el total).
- **Ventas cargadas a mano:** las de un alumno de Argentina (o sin país) tienen "Emitir factura C" en el panel, una por una o todas juntas; las del exterior siguen con "Anotar factura" (Factura E hecha en ARCA). Nada cargado a mano se factura solo.

### La factura en PDF

- Se arma al pedirla, con lo guardado: los datos que pide ARCA para una Factura C (emisor, receptor, detalle, total, período facturado, vencimiento del pago, CAE y su vencimiento) y el QR oficial de ARCA. La Nota de Crédito C nombra la factura asociada.
- Los datos del emisor (nombre, CUIT, domicilio comercial, ingresos brutos, inicio de actividades, "Responsable Monotributo") salen de la configuración del servidor. **No se muestran en ninguna otra parte**: solo en el PDF, que por ley los lleva.
- **Por defecto, el PDF lo ve solo Tallami**, desde el panel. Ningún email ni pantalla del alumno menciona la factura.
- **Si un comprador la pide**, Tallami toca "Compartir en su portal" en esa factura (o nota de crédito) y desde ese momento el alumno la ve en su compra y la puede bajar; "Dejar de compartir" la vuelve a esconder. La descarga del portal entrega solo comprobantes compartidos de ventas de ese alumno.

### Configuración y trámite de Tallami

- Variables de entorno del servidor: CUIT, certificado y clave privada (PEM), punto de venta, ambiente (homologación o producción) y los datos del emisor. Si falta alguna, la facturación automática queda **apagada**: el panel dice qué falta, las ventas se cobran igual y quedan por facturar.
- Una sola vez, Tallami (clave fiscal nivel 3): crea un punto de venta "Factura electrónica – Monotributo – Web Services", genera el certificado con el pedido que arma `npm run arca:pedido` (clave y pedido en su compu, fuera del repositorio) y lo autoriza para "wsfe" en el Administrador de Relaciones. El README lo explica paso a paso, con la prueba en homologación.
- El ticket de acceso de ARCA (dura 12 horas y no se puede pedir otro enseguida) se guarda en la base.

### Tarea diaria

Un cron de Vercel por día, protegido con un secreto, que reintenta las facturas pendientes y manda los avisos de compras sin usar (ver abajo). Si no está configurado, nada se rompe: los reintentos siguen de pasada.

### Panel "Facturación"

Arriba, el estado de la facturación automática (encendida en producción u homologación, o apagada y por qué). Después, "Para revisar": facturas con error (con el motivo de ARCA y "Reintentar"), notas de crédito por emitir (parciales y contracargos), ventas a mano por facturar (C con botón, E con el formulario de hoy) y compras de 150 días sin usar. Después, las facturas y notas de crédito emitidas, cada una con su PDF y "Compartir en su portal" / "Dejar de compartir". Al final, lo que ya existe: mes a mes, monotributo y la exportación para el contador.

### Textos y avisos del sitio (es, pt y en)

- **Botones arriba:** "BOTÓN DE ARREPENTIMIENTO" y "BOTÓN DE BAJA DE SERVICIO" en una barra fina en la parte de arriba de cada página pública, visibles sin bajar, además del pie.
- **Contratos de adhesión:** un link con el nombre exacto "Contratos de adhesión - Ley N° 24.240 de Defensa del Consumidor" en la portada, a la vista, y en el pie, que lleva a los términos.
- **Precio sin impuestos:** debajo de cada precio en pesos, en letra más chica, "PRECIO SIN IMPUESTOS NACIONALES" con el mismo monto (Factura C no suma IVA).
- **Checkout:** sin la casilla de adulto. Arriba del botón de pago, en negrita: "Tenés 10 días para arrepentirte y te devuelvo todo, salvo que ya hayas usado el servicio: el análisis o el plan ya está en tu portal, o la sesión en vivo ya empezó." La misma línea va en el email de compra.
- **Pagos desde afuera:** donde hoy dice "¿Estás en otro país? Escribime" pasa a decir que desde otro país se paga por PayPal y que escriba para coordinarlo.
- **Términos:** sale el límite de responsabilidad; se suman 30 días para corregir sin costo una entrega con errores, que el alumno puede reclamar ante la autoridad de consumo o los tribunales de su domicilio, que los resultados de la portada son de jugadores que lo autorizaron y no una promesa, que Tallami nunca entra a la cuenta de Epic de un alumno, y que un menor necesita el permiso de sus padres para comprar (sin casilla ni control).
- **Reembolsos, términos y preguntas frecuentes:** la compra no "vence": a los 120 días sin usar llega un aviso, y a los 150 días sin usar se devuelve todo; la baja después del día 10 con el trabajo sin empezar también devuelve todo; ausencias: sigue la regla de hoy (cambio gratis avisando con 24 h; llegar más de 15 minutos tarde sin avisar cuenta como sesión usada), con cuatro excepciones: dentro de los 10 días de arrepentimiento una sesión no hecha no cuenta como usada, un corte o una urgencia avisada ese mismo día se reprograma gratis, un cambio con menos de 24 h de aviso es gratis una vez por compra (el segundo cuenta como usada), y si falla Tallami el alumno elige otra sesión o el reembolso total.
- **Aviso de Epic** completo, en el pie y en los términos: "Tallami Coaching es un servicio independiente de coaching. No está afiliado, patrocinado, respaldado ni aprobado por Epic Games, Inc. Fortnite es una marca de Epic Games, Inc. y se menciona solo para indicar el juego sobre el que trata el coaching. Las imágenes y contenidos del juego pertenecen a Epic Games, Inc."
- **Contacto:** junto al horario, el área responsable: "Atención al cliente de Tallami Coaching".
- **Su nombre** (decisión del diseñador): "Tomás Allami" sigue solo donde ya está (portada, "Quién vende" de los términos, responsable de la privacidad, firma de los emails). No se agrega en ningún lugar nuevo, y ningún texto nuevo lleva CUIT, domicilio ni email.
- **Privacidad:** la leyenda textual de la AAIP (Res. 14/2018), que las facturas van a ARCA y que ventas y facturas se guardan unos 10 años por obligación fiscal. Sin domicilio, por decisión de Tallami.

### Compras sin usar

- Alcance (decisión del diseñador): solo las compras hechas en la web por Mercado Pago de los cuatro servicios, pagadas desde el día en que rigen los términos nuevos (una fecha fija en el código). Quedan afuera la Temporada Pro (se rige por el acuerdo de cada equipo) y las ventas cargadas a mano. Así, al encenderse, nada viejo recibe avisos ni aparece para devolver.
- "Sin usar" quiere decir cobrada y no entregada, sin códigos de replay enviados, sin fecha de sesión y sin ninguna entrega cargada.
- A los 120 días del pago, el alumno recibe un email (en su idioma, sin datos de Tallami) que lo invita a escribir por el chat y le recuerda que a los 150 días se le devuelve la plata.
- A los 150 días, la venta aparece en "Para revisar" como "Devolver"; Tallami devuelve en Mercado Pago y, al llegar el aviso, la venta pasa a reembolsada y sale la nota de crédito.

### Base de datos

Migración 0010, con RLS: comprobantes electrónicos (factura o nota de crédito, venta, tipo, punto de venta, número, fecha, importe, período, CAE y su vencimiento, comprobante asociado, estado, intentos y último error, ambiente, y desde cuándo está compartido con el alumno) y el ticket de acceso de ARCA. Al autorizarse una factura, la venta queda marcada como facturada con el tipo, número y fecha, así el resto del panel y la exportación siguen igual.

### Seguridad

- La clave privada y el certificado viven solo en variables de entorno del servidor; ningún log, error ni pantalla los muestra.
- La descarga del alumno lee la sesión y entrega solo comprobantes de sus ventas; la del panel empieza con `requireAdmin()`.
- La tarea diaria compara el secreto en tiempo constante.
- Los logs llevan tipos de error e ids internos, sin datos de alumnos.

### Pruebas

Sin red y sin ARCA real: el emisor de comprobantes es una interfaz con una implementación real (librería `arca-sdk` 3.0.0, fijada) y una falsa para los e2e, que habla con el servidor falso que ya existe. Casos: pago aprobado → una factura; aviso repetido → una sola; ARCA caída → pendiente, reintento y una sola; corte después de autorizar → se adopta, no se duplica; reembolso → nota de crédito; venta a mano → botón; fuera de término; el PDF no aparece en el portal hasta que Tallami lo comparte, y después lo baja solo su dueño; ningún email de compra menciona la factura; facturación apagada; textos nuevos en los tres idiomas; checkout sin casilla; axe en las pantallas nuevas.

## Lo que Tallami tiene que hacer

1. El trámite de ARCA de arriba y cargar las variables en Vercel (sin eso, todo funciona menos la factura automática).
2. Recomendado y gratis, fuera de este trabajo: inscribir la base en la AAIP. Recomendado: Vercel Pro (el plan gratis es para uso no comercial).

## Queda a criterio de quien lo construya

- El diseño visual de la barra de arriba, del PDF y de las secciones nuevas del panel, dentro de la marca.
- La redacción final de los textos en los tres idiomas, sin inventar datos ni cambiar las reglas de arriba.
- Cómo se ordena internamente la emisión (bloqueo, cola), mientras cumpla "una venta, una factura".
