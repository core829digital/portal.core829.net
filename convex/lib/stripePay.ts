import type { Doc } from "../_generated/dataModel";

const OPEN = new Set(["sent", "overdue"]);

/** Importo minimo che Stripe accetta in euro: sotto, il pagamento online non e' possibile. */
export const STRIPE_MIN_CENTS = 50;

/**
 * Il pulsante «Paga ora» c'e' SOLO se:
 *  1. lo ha deciso l'amministratore per quel pagamento (`payNowEnabled`);
 *  2. il pagamento e' ancora aperto (da pagare o scaduto);
 *  3. non e' coperto da un addebito automatico attivo (se c'e' l'addebito automatico, ci pensa lui);
 *  4. l'importo e' pagabile online.
 */
export function payNowAllowed(invoice: Doc<"invoices">, subscription: Doc<"subscriptions"> | null): boolean {
  if (invoice.payNowEnabled !== true || !OPEN.has(invoice.status) || invoice.amountCents < STRIPE_MIN_CENTS) return false;
  const autoCharged = subscription !== null && subscription.stripeSubscriptionId !== undefined && subscription.status === "active";
  return !autoCharged;
}
