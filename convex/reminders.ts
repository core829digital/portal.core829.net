import { internalMutation } from "./_generated/server";
import { audit } from "./lib/audit";
import { coversRenewal, RENEWAL_LEAD_DAYS, renewalInvoiceNumber } from "./lib/renewalInvoices";
import { advanceRenewal, DAY_MS } from "./lib/reminders";
import { STRIPE_MIN_CENTS } from "./lib/stripePay";

const BATCH = 100;

/**
 * Lavoro periodico (vedi crons.ts): porta avanti la data di rinnovo degli abbonamenti attivi quando e' passata.
 * Le email di promemoria NON partono da qui: l'unico promemoria ai clienti e' quello delle 10:30 del giorno prima
 * (convex/paymentReminders.ts). Le query non leggono l'orologio, quindi l'avanzamento avviene qui.
 */
export const run = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ advanced: number }> => {
    const now = Date.now();
    const past = await ctx.db
      .query("subscriptions")
      .withIndex("by_status_and_nextRenewalAt", (q) => q.eq("status", "active").lt("nextRenewalAt", now - DAY_MS))
      .take(BATCH);
    let advanced = 0;
    for (const subscription of past) {
      if (subscription.nextRenewalAt === undefined) continue;
      const anchorDay = new Date(subscription.startedAt).getUTCDate();
      const next = advanceRenewal(subscription.nextRenewalAt, subscription.interval, now, anchorDay);
      if (next !== subscription.nextRenewalAt) {
        await ctx.db.patch("subscriptions", subscription._id, { nextRenewalAt: next });
        advanced++;
      }
    }
    return { advanced };
  },
});

/**
 * Lavoro periodico: ~12 giorni prima di ogni rinnovo crea da solo il pagamento del cliente (da pagare, con «Paga ora» gia' attivo).
 * Cosi' il cliente lo vede nel portale (mai «non c'e' niente») e puo' pagare in anticipo. Se l'addebito automatico e' attivo,
 * l'addebito di Stripe lo chiude da solo. Un rinnovo con un pagamento gia' collegato (anche creato a mano) non ne riceve un secondo.
 * Non e' una fattura fiscale: la emette la commercialista. Il cliente NON riceve un'email da qui: ci pensa l'avviso a 10 giorni.
 */
export const generateRenewalInvoices = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ created: number }> => {
    const now = Date.now();
    const upcoming = await ctx.db
      .query("subscriptions")
      .withIndex("by_status_and_nextRenewalAt", (q) => q.eq("status", "active").gte("nextRenewalAt", now - DAY_MS).lt("nextRenewalAt", now + RENEWAL_LEAD_DAYS * DAY_MS))
      .take(BATCH);
    let created = 0;
    for (const sub of upcoming) {
      const renewalAt = sub.nextRenewalAt;
      if (renewalAt === undefined || sub.amountCents <= 0) continue;
      const client = await ctx.db.get("clients", sub.clientId);
      if (!client || client.status === "closed") continue;
      const linked = await ctx.db.query("invoices").withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", sub._id)).order("desc").take(100);
      if (coversRenewal(linked, renewalAt)) continue;
      const number = await renewalInvoiceNumber(ctx, sub._id, renewalAt, "ABB");
      const id = await ctx.db.insert("invoices", {
        clientId: sub.clientId,
        subscriptionId: sub._id,
        projectId: sub.projectId,
        number,
        issuedAt: Math.min(now, renewalAt),
        dueAt: renewalAt,
        amountCents: sub.amountCents,
        currency: "EUR",
        status: "sent",
        note: `Abbonamento «${sub.name}»`,
        visibleToClient: true,
        payNowEnabled: sub.amountCents >= STRIPE_MIN_CENTS,
        renewalFor: renewalAt,
      });
      await audit(ctx, { actorType: "system", clientId: sub.clientId, action: "invoice.auto_generated", resourceType: "invoice", resourceId: id, metadata: { amountCents: sub.amountCents } });
      created++;
    }
    return { created };
  },
});
