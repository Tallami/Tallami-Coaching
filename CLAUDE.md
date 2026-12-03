# Tallami Coaching — web oficial

Sitio para vender los servicios de coaching de Fortnite competitivo de Tomás Allami ("Tallami").
Plan completo del proyecto: https://claude.ai/code/artifact/591e86f6-ddbb-4512-93eb-916d8db9263c

## Quién es Tallami
- Coach de Fortnite competitivo, Argentina. Redes: x.com/tallami1, twitch.tv/tallami, youtube.com/@tallami1, instagram.com/tallami1, tiktok.com/@tallami
- Palmarés como coach: 3 victorias de FNCS (CH5S2 con Randu & Lewa, CH5S3 con K1ng & Fazer, CH6S1 con K1ng & Fazer & Phzin), Reload Elite Series 1º (Phzin & Edson; Romero & Lewa), Second Chance 1º (K1ng & Fazer), Globals 2024 (22º), 2025 (11º y 12º), 2026 (14º), Esports World Cup (ESL 9º, Reload 5º).
- USD 45.300 en ganancias de coaching registradas desde CH5S4.
- Los jugadores del Excel de coaching autorizaron mostrar su nombre y resultado.

## Público
Jugadores competitivos de Latinoamérica: Argentina, Brasil y México primero. Muchos son menores de edad: el checkout lo acepta y paga un adulto responsable.

## Idiomas
Español (principal), portugués de Brasil e inglés. Rutas `/es`, `/pt`, `/en` con next-intl.

## Stack
Next.js (App Router) + TypeScript + Tailwind + shadcn/ui · Vercel · Supabase (DB, login con Discord y Google, storage) · Sanity (CMS) · Cal.com · Resend · bot de Discord.

## Pagos
Mercado Pago (Argentina), ya en la web · Takenos (Pix, a confirmar con ellos) · PayPal (exterior) · cripto, más adelante. Todos los proveedores escriben en una sola tabla de pedidos; un pedido pagado crea la venta en el panel, su factura C en ARCA (automática, por el servicio web; `src/invoicing/`), manda los emails y muestra la compra en el portal. La factura en PDF no le llega al alumno salvo que Tallami la comparta. Lo demás se coordina por el chat del portal. Guía en el README, secciones "Pagos" y "Facturación automática".

## Servicios y precios (USD)
| Servicio | Precio |
| --- | --- |
| VOD review de 3 partidas (códigos de replay, entrega 72 h desde que llegan) | 30 |
| VOD review de torneo completo (códigos de replay, entrega 96 h desde que llegan) | 60 |
| VOD review en vivo (60 min) | 45 |
| Plan de juego personalizado | 120 |
| Temporada Pro | 2500 por equipo, toda la temporada (por aplicación) |

Ya no se venden (quedan en el panel para las ventas viejas): Clase 1 a 1, pack de 4 clases, Coaching de torneo.

## Cómo trabajar en este proyecto
1. Antes de construir, usá el flujo de Superpowers: brainstorming → plan → ejecución por subagentes → tests.
2. UI: aplicá `frontend-design` y la skill `ui-ux-pro-max`; revisá con `web-design-guidelines` y `react-best-practices`.
3. Documentación de librerías: consultala con el MCP `context7`, nunca de memoria. Si context7 no está disponible (por ejemplo en la nube), usá la documentación oficial vía búsqueda web.
4. Probá cada flujo de compra con el MCP `playwright` (o, en la nube, con la skill `webapp-testing`) antes de dar algo por terminado.
5. Antes de cada deploy: `web-quality-audit` (velocidad, accesibilidad, SEO).
6. Textos de venta: `copywriting`, `cro`, `offers`; nunca inventar testimonios ni resultados.
7. Todas las skills (incluidas Superpowers, ui-ux-pro-max y web-quality-skills) viven en `.claude/skills/`.
8. Subagentes disponibles en `.claude/agents/`: nextjs-developer, frontend-developer, fullstack-developer, ui-designer, payment-integration, seo-specialist, security-auditor, qa-expert, accessibility-tester, performance-engineer, content-marketer.
