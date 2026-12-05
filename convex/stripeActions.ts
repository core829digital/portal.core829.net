import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, env, internalAction } from "./_generated/server";
import { fail, INVALID_LINK_MESSAGE } from "./lib/errors";
import { StripeApiError, stripePost } from "./lib/stripeApi";

/**
 * Chiamate dal portale verso Stripe. Regole:
 *  - il cliente non sceglie mai importo, cliente o abbonamento: arrivano dal database, dopo aver verificato il suo link;
 *  - la chiave segreta (STRIPE_SECRET_KEY) vive solo nell'ambiente di Convex e non esce mai verso il browser;
 *  - gli errori di Stripe non vengono mai mostrati cosi' come sono (potrebbero contenere dati): messaggio generico.
 */

const NOT_CONFIGURED = "I pagamenti online non sono ancora attivi. Scrivici e ti aiutiamo subito.";
const GENERIC = "Non siamo riusciti ad aprire il pagamento. Riprova tra poco o contattaci.";

function secretKey(): string {
  if (!env.STRIPE_SECRET_KEY) return fail("BAD_STATE", NOT_CONFIGURED);
  return env.STRIPE_SECRET_KEY;
}

/** Indirizzo pubblico del portale, senza barra finale. Serve a dire a Stripe dove riportare il cliente. */
function siteBase(): string {
  // SITE_URL puo' contenere piu' indirizzi separati da virgola: il primo e' quello ufficiale (stessa regola del resto del portale).
  const base = (env.SITE_URL ?? "").split(",")[0].trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) return fail("BAD_STATE", NOT_CONFIGURED);
  return base;
}

async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    if (e instanceof StripeApiError) return fail("BAD_STATE", GENERIC);
    throw e;
  }
}

/** Trova o crea il cliente su Stripe e lo ricorda nel portale (cosi' il metodo di pagamento si riusa e i registri coincidono). */
async function ensureCustomer(
  ctx: { runMutation: (ref: typeof internal.stripe.rememberCustomer, args: { clientId: Id<"clients">; customerId: string }) => Promise<null> },
  key: string,
  client: { clientId: Id<"clients">; email: string; name: string; stripeCustomerId: string | null },
): Promise<string> {
  if (client.stripeCustomerId) return client.stripeCustomerId;
  const customer = await stripePost<{ id: string }>(
    key,
    "/customers",
    { email: client.email, name: client.name, metadata: { portalClientId: client.clientId } },
    `customer-${client.clientId}`,
  );
  await ctx.runMutation(internal.stripe.rememberCustomer, { clientId: client.clientId, customerId: customer.id });
  return customer.id;
}

/**
 * «Paga ora»: apre la pagina di pagamento di Stripe per UN pagamento del cliente.
 * Si autorizza dal link personale del cliente; il pagamento deve essere stato abilitato dall'amministratore.
 * Restituisce solo l'indirizzo della pagina di Stripe.
 */
export const createPayNowSession = action({
  args: { token: v.string(), invoiceId: v.id("invoices") },
  handler: async (ctx, args): Promise<{ url: string }> => {
    const key = secretKey();
    const base = siteBase();
    const clientId: Id<"clients"> | null = await ctx.runQuery(internal.stripe.clientForToken, { token: args.token });
    if (!clientId) return fail("INVALID_LINK", INVALID_LINK_MESSAGE);
    const info = await ctx.runQuery(internal.stripe.payNowContext, { clientId, invoiceId: args.invoiceId });
    if (!info) return fail("BAD_STATE", "Questo pagamento non si può pagare online.");

    return await run(async () => {
      const customerId = await ensureCustomer(ctx, key, { clientId, email: info.clientEmail, name: info.clientName, stripeCustomerId: info.stripeCustomerId });
      const back = `${base}/c`;
      const session = await stripePost<{ url?: string }>(
        key,
        "/checkout/sessions",
        {
          mode: "payment",
          customer: customerId,
          payment_method_types: ["card", "sepa_debit"],
          line_items: [
            {
              quantity: 1,
              price_data: { currency: "eur", unit_amount: info.amountCents, product_data: { name: `Pagamento n. ${info.number} · CORE829` } },
            },
          ],
          metadata: { portalInvoiceId: args.invoiceId, portalClientId: clientId },
          payment_intent_data: { metadata: { portalInvoiceId: args.invoiceId, portalClientId: clientId } },
          success_url: `${back}?pagamento=ok`,
          cancel_url: `${back}?pagamento=annullato`,
        },
        // Stessa richiesta ripetuta = stessa pagina (evita sessioni doppie con un doppio clic).
        `paynow-${args.invoiceId}-${info.amountCents}-${Math.floor(Date.now() / 600_000)}`,
      );
      if (!session.url) return fail("BAD_STATE", GENERIC);
      return { url: session.url };
    });
  },
});

/**
 * Amministratore: crea il link con cui il cliente attiva l'addebito automatico (carta o addebito SEPA) per un abbonamento.
 * Se l'abbonamento ha una data di rinnovo futura, il primo addebito parte a quella data (non subito).
 */
export const createAutopayLink = action({
  args: { subscriptionId: v.id("subscriptions") },
  handler: async (ctx, args): Promise<{ url: string }> => {
    await ctx.runQuery(internal.docStudio.assertAdmin, {}); // prima di tutto: solo l'amministratore crea link di addebito
    const key = secretKey();
    const base = siteBase();
    const info = await ctx.runQuery(internal.stripe.subscriptionContext, { subscriptionId: args.subscriptionId });
    if (!info) return fail("NOT_FOUND", "Abbonamento non trovato.");
    if (info.status !== "active") return fail("BAD_STATE", "L'abbonamento non è attivo.");
    if (info.alreadyLinked) return fail("BAD_STATE", "L'addebito automatico è già attivo.");

    return await run(async () => {
      const customerId = await ensureCustomer(ctx, key, { clientId: info.clientId, email: info.clientEmail, name: info.clientName, stripeCustomerId: info.stripeCustomerId });
      const now = Date.now();
      // Primo addebito alla data di rinnovo, se e' nel futuro ed entro un ciclo; altrimenti subito.
      const anchorMs = info.nextRenewalAt !== null && info.nextRenewalAt > now + 3_600_000 ? info.nextRenewalAt : null;
      const session = await stripePost<{ url?: string }>(
        key,
        "/checkout/sessions",
        {
          mode: "subscription",
          customer: customerId,
          payment_method_types: ["card", "sepa_debit"],
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: "eur",
                unit_amount: info.amountCents,
                recurring: { interval: info.interval },
                product_data: { name: `${info.name} · CORE829` },
              },
            },
          ],
          subscription_data: {
            metadata: { portalSubscriptionId: args.subscriptionId, portalClientId: info.clientId },
            ...(anchorMs !== null ? { billing_cycle_anchor: Math.floor(anchorMs / 1000), proration_behavior: "none" } : {}),
          },
          metadata: { portalSubscriptionId: args.subscriptionId, portalClientId: info.clientId },
          success_url: `${base}/c?addebito=ok`,
          cancel_url: `${base}/c?addebito=annullato`,
        },
        `autopay-${args.subscriptionId}-${info.amountCents}-${Math.floor(now / 600_000)}`,
      );
      if (!session.url) return fail("BAD_STATE", GENERIC);
      return { url: session.url };
    });
  },
});

/**
 * Cliente: apre il portale di Stripe dove cambia carta/IBAN e vede le sue ricevute.
 * Richiede il codice di sblocco (e' un'area con dati di pagamento).
 */
export const createCustomerPortalSession = action({
  args: { token: v.string(), unlockToken: v.string() },
  handler: async (ctx, args): Promise<{ url: string }> => {
    const key = secretKey();
    const base = siteBase();
    const clientId: Id<"clients"> | null = await ctx.runQuery(internal.stripe.clientForUnlockedToken, { token: args.token, unlockToken: args.unlockToken });
    if (!clientId) return fail("UNLOCK_REQUIRED", "Inserisci il codice ricevuto via email.");
    const customerId = await ctx.runQuery(internal.stripe.customerForPortal, { clientId });
    if (!customerId) return fail("BAD_STATE", "Non c'è ancora un metodo di pagamento da gestire.");
    return await run(async () => {
      const session = await stripePost<{ url?: string }>(key, "/billing_portal/sessions", { customer: customerId, return_url: `${base}/c` });
      if (!session.url) return fail("BAD_STATE", GENERIC);
      return { url: session.url };
    });
  },
});

/**
 * Il cliente ha pagato PRIMA dell'addebito automatico (con «Paga ora» o a mano): su Stripe si sposta il prossimo addebito
 * alla data del ciclo successivo, cosi' non paga due volte. Solo interna: la chiama il sistema dopo aver registrato l'incasso.
 * Se Stripe non risponde, si riprova una volta dopo un'ora; se fallisce ancora, l'amministratore riceve un avviso.
 */
export const deferAutopay = internalAction({
  args: { subscriptionId: v.id("subscriptions"), stripeSubscriptionId: v.string(), nextChargeAt: v.number(), attempt: v.optional(v.number()) },
  handler: async (ctx, args): Promise<null> => {
    const key = env.STRIPE_SECRET_KEY;
    if (!key) return null;
    try {
      await stripePost(
        key,
        `/subscriptions/${encodeURIComponent(args.stripeSubscriptionId)}`,
        { trial_end: Math.floor(args.nextChargeAt / 1000), proration_behavior: "none" },
        `defer-${args.stripeSubscriptionId}-${Math.floor(args.nextChargeAt / 1000)}`,
      );
    } catch {
      if ((args.attempt ?? 0) < 1) {
        await ctx.scheduler.runAfter(3_600_000, internal.stripeActions.deferAutopay, { ...args, attempt: 1 });
      } else {
        await ctx.runMutation(internal.stripe.deferFailed, { subscriptionId: args.subscriptionId });
      }
    }
    return null;
  },
});
