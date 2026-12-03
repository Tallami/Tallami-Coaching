// Reembolsos y arrepentimiento, en los tres idiomas. Siguen la investigación del 2026-11-26
// (`reports/Facturación mensual y requisitos legales.md`, fuera de git) y las decisiones de Tallami:
// las reglas son las que aceptó (diseño de pagos, "Reglas aceptadas") y las de las compras sin usar y
// las ausencias del diseño de facturación y textos legales (2026-11-27).
//
// Los 120 y 150 días salen de `src/payments/policy.ts` (los mismos que cumple la tarea diaria); los 10
// días, las 24 horas y los 15 minutos son reglas sin código y van escritos, como en las preguntas
// frecuentes.

import type { Locale } from "@/i18n/routing";
import { UNUSED_POLICY_FROM, UNUSED_REFUND_DAYS, UNUSED_REMINDER_DAYS } from "@/payments/policy";
import type { LegalDocument } from "./types";

/** Desde el día en que rigen las reglas nuevas de las compras sin usar. */
const UPDATED_ON = UNUSED_POLICY_FROM;
const REMINDER_DAYS = UNUSED_REMINDER_DAYS;
const REFUND_DAYS = UNUSED_REFUND_DAYS;

export const REFUNDS: Record<Locale, LegalDocument> = {
  es: {
    title: "Reembolsos y arrepentimiento",
    description: "Cuándo podés pedir que te devuelvan lo que pagaste, cómo se pide y cómo se devuelve.",
    updatedOn: UPDATED_ON,
    sections: [
      {
        heading: "Tus 10 días para arrepentirte",
        paragraphs: [
          "Tenés 10 días corridos desde la compra para arrepentirte y pedir que te devuelvan todo lo que pagaste, salvo que ya hayas usado el servicio (más abajo, «Cuándo cuenta como usado»). No hace falta que expliques por qué.",
          "La misma regla vale desde cualquier país, y es un derecho que no se puede renunciar.",
        ],
      },
      {
        heading: "Cómo pedirlo",
        paragraphs: [
          "Usá el BOTÓN DE ARREPENTIMIENTO, que está arriba de cada página y también al pie. No hace falta entrar con tu cuenta: completás tu nombre, tu email y, si lo tenés, el número de tu compra.",
          "Al mandarlo ves en pantalla un código de tu pedido, que también te llega por email. Guardalo: con ese código Tallami encuentra tu pedido.",
          "Para dar de baja un servicio, como la Temporada Pro, usá el BOTÓN DE BAJA DE SERVICIO, que funciona igual.",
          "Si pedís la baja con el BOTÓN DE BAJA DE SERVICIO después del día 10 y el trabajo todavía no empezó, Tallami te devuelve todo.",
        ],
      },
      {
        heading: "Cuándo cuenta como usado",
        paragraphs: [
          "VOD review de 3 partidas y VOD review de torneo completo: cuando el video con el análisis está en tu portal.",
          "Plan de juego personalizado: cuando el plan está en tu portal.",
          "VOD review en vivo: cuando empieza la sesión.",
          "Temporada Pro: lo fija el acuerdo de cada equipo.",
          "Mientras el servicio no se haya usado, dentro de los 10 días el reembolso es completo.",
        ],
      },
      {
        heading: "Sesiones en vivo: cambios y ausencias",
        paragraphs: [
          "Una sesión en vivo se puede cambiar sin costo si avisás con al menos 24 horas.",
          "Si no avisás y pasan 15 minutos del inicio sin que te conectes, la sesión cuenta como usada.",
          "Dentro de los 10 días de arrepentimiento, una sesión que no se hizo no cuenta como usada.",
          "Si hay un corte de luz o de internet, o una urgencia, y avisás ese mismo día, la sesión se reprograma gratis.",
          "Un cambio con menos de 24 horas de aviso es gratis una vez por compra. El segundo cuenta como usado.",
          "Si el que falta es Tallami, elegís otra sesión o el reembolso completo.",
        ],
      },
      {
        heading: "Compras sin usar",
        paragraphs: [
          "Una compra hecha en esta web con Mercado Pago no caduca: si no se usa en 150 días, se devuelve el dinero. «Sin usar» quiere decir cobrada y todavía sin entregar: no mandaste los códigos de replay, no hay fecha de sesión y Tallami no cargó ninguna entrega.",
          `A los ${REMINDER_DAYS} días sin usar, Tallami te escribe un aviso por email para coordinar por el chat del portal.`,
          `A los ${REFUND_DAYS} días sin usar, Tallami te devuelve todo lo que pagaste.`,
          "Vale para las compras de los cuatro servicios pagadas en esta web con Mercado Pago desde el 27 de noviembre de 2026. La Temporada Pro se rige por el acuerdo de cada equipo.",
        ],
      },
      {
        heading: "Cómo se devuelve el dinero",
        paragraphs: [
          "Tallami te devuelve por Mercado Pago lo que pagaste, en pesos.",
          "Cuándo lo ves acreditado depende de Mercado Pago y del medio de pago que usaste.",
        ],
      },
    ],
  },
  pt: {
    title: "Reembolsos e arrependimento",
    description: "Quando você pode pedir a devolução do que pagou, como pedir e como o dinheiro é devolvido.",
    updatedOn: UPDATED_ON,
    sections: [
      {
        heading: "Seus 10 dias para se arrepender",
        paragraphs: [
          "Você tem 10 dias corridos a partir da compra para se arrepender e pedir a devolução de tudo o que pagou, a menos que você já tenha usado o serviço (mais abaixo, “Quando conta como usado”). Não precisa explicar o motivo.",
          "A mesma regra vale de qualquer país, e é um direito que não pode ser renunciado.",
        ],
      },
      {
        heading: "Como pedir",
        paragraphs: [
          "Use o BOTÓN DE ARREPENTIMIENTO, que fica no alto de cada página e também no rodapé. Não precisa entrar com a sua conta: você preenche o seu nome, o seu e-mail e, se tiver, o número da sua compra.",
          "Ao enviar, você vê na tela um código do seu pedido, que também chega por e-mail. Guarde-o: com esse código o Tallami encontra o seu pedido.",
          "Para cancelar um serviço, como a Temporada Pro, use o BOTÓN DE BAJA DE SERVICIO, que funciona do mesmo jeito.",
          "Se você pedir o cancelamento com o BOTÓN DE BAJA DE SERVICIO depois do dia 10 e o trabalho ainda não tiver começado, o Tallami devolve tudo.",
        ],
      },
      {
        heading: "Quando conta como usado",
        paragraphs: [
          "VOD review de 3 partidas e VOD review de torneio completo: quando o vídeo com a análise está no seu portal.",
          "Plano de jogo personalizado: quando o plano está no seu portal.",
          "VOD review ao vivo: quando a sessão começa.",
          "Temporada Pro: definido no acordo de cada equipe.",
          "Enquanto o serviço não tiver sido usado, dentro dos 10 dias o reembolso é integral.",
        ],
      },
      {
        heading: "Sessões ao vivo: remarcação e ausências",
        paragraphs: [
          "Uma sessão ao vivo pode ser remarcada sem custo se você avisar com pelo menos 24 horas de antecedência.",
          "Se você não avisar e passarem 15 minutos do início sem que você se conecte, a sessão conta como usada.",
          "Dentro dos 10 dias de arrependimento, uma sessão que não aconteceu não conta como usada.",
          "Se faltar luz ou internet, ou houver uma urgência, e você avisar no mesmo dia, a sessão é remarcada de graça.",
          "Uma troca com menos de 24 horas de aviso é gratuita uma vez por compra. A segunda conta como usada.",
          "Se quem faltar for o Tallami, você escolhe outra sessão ou o reembolso integral.",
        ],
      },
      {
        heading: "Compras não usadas",
        paragraphs: [
          "Uma compra feita neste site com Mercado Pago não expira: se não for usada em 150 dias, o dinheiro é devolvido. “Sem uso” quer dizer paga e ainda sem entrega: você não enviou os códigos de replay, não há data de sessão e o Tallami não subiu nenhuma entrega.",
          `Aos ${REMINDER_DAYS} dias sem uso, o Tallami envia um aviso por e-mail para combinarem pelo chat do portal.`,
          `Aos ${REFUND_DAYS} dias sem uso, o Tallami devolve tudo o que você pagou.`,
          "Vale para as compras dos quatro serviços pagas neste site com Mercado Pago a partir de 27 de novembro de 2026. A Temporada Pro segue o acordo de cada equipe.",
        ],
      },
      {
        heading: "Como o dinheiro é devolvido",
        paragraphs: [
          "O Tallami devolve pelo Mercado Pago o que você pagou, em pesos.",
          "Quando o valor aparece depende do Mercado Pago e do meio de pagamento que você usou.",
        ],
      },
    ],
  },
  en: {
    title: "Refunds and withdrawal",
    description: "When you can ask for your money back, how to ask and how it's returned.",
    updatedOn: UPDATED_ON,
    sections: [
      {
        heading: "Your 10 days to change your mind",
        paragraphs: [
          "You have 10 calendar days from the purchase to change your mind and get back everything you paid, unless you have already used the service (see “When it counts as used” below). You don't need to say why.",
          "The same rule applies from any country, and it's a right that can't be waived.",
        ],
      },
      {
        heading: "How to ask",
        paragraphs: [
          "Use the BOTÓN DE ARREPENTIMIENTO (withdrawal button), at the top of every page and also at the bottom. You don't need to sign in: you fill in your name, your email and, if you have it, your purchase number.",
          "When you send it, you see a code for your request on screen, and it also arrives by email. Keep it: with that code Tallami finds your request.",
          "To cancel a service, such as Temporada Pro, use the BOTÓN DE BAJA DE SERVICIO (cancellation button), which works the same way.",
          "If you cancel with the BOTÓN DE BAJA DE SERVICIO after day 10 and the work has not started yet, Tallami refunds everything.",
        ],
      },
      {
        heading: "When it counts as used",
        paragraphs: [
          "3-game VOD review and full tournament VOD review: when the analysis video is in your portal.",
          "Custom game plan: when the plan is in your portal.",
          "Live VOD review: when the session starts.",
          "Temporada Pro: set in each team's agreement.",
          "As long as the service hasn't been used, within the 10 days the refund is full.",
        ],
      },
      {
        heading: "Live sessions: rescheduling and no-shows",
        paragraphs: [
          "A live session can be moved at no cost if you give at least 24 hours' notice.",
          "If you don't give notice and 15 minutes pass from the start without you joining, the session counts as used.",
          "Within the 10 days of withdrawal, a session that did not take place does not count as used.",
          "If the power or the internet goes out, or there is an emergency, and you tell Tallami the same day, the session is rescheduled for free.",
          "A change with less than 24 hours' notice is free once per purchase. The second one counts as used.",
          "If Tallami is the one who misses it, you choose another session or a full refund.",
        ],
      },
      {
        heading: "Unused purchases",
        paragraphs: [
          "A purchase made on this site with Mercado Pago does not expire: if it isn't used within 150 days, the money is refunded. “Unused” means paid but not yet delivered: you haven't sent the replay codes, there is no session date and Tallami hasn't uploaded any delivery.",
          `At ${REMINDER_DAYS} days unused, Tallami sends you a reminder by email so you can arrange things in the portal chat.`,
          `At ${REFUND_DAYS} days unused, Tallami refunds everything you paid.`,
          "This applies to purchases of the four services paid on this site with Mercado Pago from November 27, 2026. Temporada Pro follows each team's agreement.",
        ],
      },
      {
        heading: "How the money is returned",
        paragraphs: [
          "Tallami refunds what you paid, in pesos, through Mercado Pago.",
          "When you see it credited depends on Mercado Pago and the payment method you used.",
        ],
      },
    ],
  },
};
