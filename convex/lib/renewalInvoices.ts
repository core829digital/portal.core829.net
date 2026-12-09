import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { addInterval, DAY_MS, renewalAnchorDay } from "./reminders";

/**
 * Pagamenti dei rinnovi degli abbonamenti, creati dal sistema.
 *  - Il pagamento del rinnovo si crea da solo ~12 giorni prima della scadenza (cosi' il cliente lo vede e puo' pagarlo subito con «Paga ora»).
 *  - Se arriva un incasso da Stripe senza pagamento aperto, il pagamento si crea gia' «pagato» (vedi stripe.ts).
 *  - NON sono fatture fiscali: la fattura fiscale la emette la commercialista.
 */

/** Quanti giorni prima del rinnovo si crea il pagamento. Deve superare i 10 giorni dell'avviso al cliente. */
export const RENEWAL_LEAD_DAYS = 12;

/** Margine entro cui un pagamento gia' collegato all'abbonamento conta come «quello di questo rinnovo» (es. creato a mano). */
const SAME_RENEWAL_MS = 7 * DAY_MS;

/** Il rinnovo di questo abbonamento ha gia' un pagamento (anche creato a mano, anche pagato)? */
export function coversRenewal(linked: Doc<"invoices">[], renewalAt: number): boolean {
  return linked.some((i) => i.status !== "cancelled" && (i.renewalFor === renewalAt || Math.abs(i.dueAt - renewalAt) <= SAME_RENEWAL_MS));
}

/** Numero univoco e leggibile: ABB-20261211-AB12C. Cambia suffisso solo in caso di collisione. */
export async function renewalInvoiceNumber(ctx: QueryCtx, subscriptionId: string, at: number, prefix: "ABB" | "PAG"): Promise<string> {
  const d = new Date(at);
  const day = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  const base = `${prefix}-${day}-${subscriptionId.slice(-5).toUpperCase()}`.replace(/[^A-Za-z0-9-]/g, "X");
  for (let n = 1; n <= 20; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    const taken = await ctx.db.query("invoices").withIndex("by_number", (q) => q.eq("number", candidate)).first();
    if (!taken) return candidate;
  }
  return `${base}-${Math.floor(at / 1000)}`;
}

/**
 * Un pagamento di rinnovo e' stato incassato (Stripe, «Paga ora» o segnato a mano):
 *  1. la data di rinnovo dell'abbonamento passa al ciclo successivo (il portale non mostra piu' la vecchia scadenza);
 *  2. se l'addebito automatico e' attivo e l'incasso NON e' l'addebito di Stripe stesso (cioe' ha pagato in anticipo),
 *     si sposta su Stripe il prossimo addebito: cosi' il cliente non paga due volte.
 * Vale solo per i pagamenti creati dal sistema (`renewalFor`) e solo se la data coincide: nessun effetto su pagamenti singoli.
 */
export async function afterRenewalSettled(ctx: MutationCtx, invoice: Doc<"invoices">, opts: { chargedByStripeSubscription: boolean }): Promise<void> {
  if (!invoice.subscriptionId || invoice.renewalFor === undefined) return;
  const sub = await ctx.db.get("subscriptions", invoice.subscriptionId);
  if (!sub || sub.status !== "active" || sub.nextRenewalAt !== invoice.renewalFor) return;
  const next = addInterval(sub.nextRenewalAt, sub.interval, renewalAnchorDay(sub));
  await ctx.db.patch("subscriptions", sub._id, { nextRenewalAt: next });
  if (sub.stripeSubscriptionId && !opts.chargedByStripeSubscription) {
    await ctx.scheduler.runAfter(0, internal.stripeActions.deferAutopay, {
      subscriptionId: sub._id,
      stripeSubscriptionId: sub.stripeSubscriptionId,
      nextChargeAt: next,
    });
  }
}
