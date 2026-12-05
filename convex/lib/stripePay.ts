import type { Doc } from "../_generated/dataModel";

const OPEN = new Set(["sent", "overdue"]);

/** Importo minimo che Stripe accetta in euro: sotto, il pagamento online non e' possibile. */
export const STRIPE_MIN_CENTS = 50;

/**
 * Il pulsante «Paga ora» c'e' SOLO se:
 *  1. lo ha deciso l'amministratore per quel pagamento (`payNowEnabled`);
 *  2. il pagamento e' ancora aperto (da pagare o scaduto);
 *  3. l'importo e' pagabile online.
 * Vale anche per chi ha l'addebito automatico: se il cliente paga prima, l'addebito successivo di Stripe
 * non trovera' un pagamento aperto e comparira' tra gli «incassi da abbinare» (con avviso all'amministratore).
 */
export function payNowAllowed(invoice: Doc<"invoices">): boolean {
  return invoice.payNowEnabled === true && OPEN.has(invoice.status) && invoice.amountCents >= STRIPE_MIN_CENTS;
}
