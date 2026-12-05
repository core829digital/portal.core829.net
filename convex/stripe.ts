import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { audit } from "./lib/audit";
import { requireAdmin } from "./lib/auth";
import { fail } from "./lib/errors";
import { notify } from "./lib/notify";
import { closeLinkedDeadlines } from "./deadlines";
import { requireUnlock, resolveLink } from "./lib/links";
import { payNowAllowed } from "./lib/stripePay";
import { afterRenewalSettled, RENEWAL_LEAD_DAYS, renewalInvoiceNumber } from "./lib/renewalInvoices";
import { DAY_MS, formatDateIt, formatEuroIt } from "./lib/reminders";

/**
 * Incassi da Stripe. Tutte le funzioni di scrittura qui sotto sono INTERNE: le chiama soltanto l'endpoint
 * `/webhooks/stripe` DOPO aver verificato la firma. Nessun cliente puo' dichiararsi "pagato" da solo.
 *
 * Regole d'oro:
 *  - idempotente: lo stesso evento (o lo stesso incasso) si registra una volta sola;
 *  - mai fidarsi dei dati dell'evento senza ricontrollarli: il pagamento si abbina SOLO se cliente e importo coincidono;
 *  - se qualcosa non torna (importo diverso, pagamento gia' chiuso...) i soldi risultano comunque incassati nel registro
 *    e l'amministratore riceve un avviso: non si perde mai un incasso e non si segna "pagato" per errore.
 */

const OPEN = new Set(["sent", "overdue"]);

/** Segna l'evento come gia' elaborato. Falso se era gia' stato visto (Stripe ripete i messaggi). */
async function claimEvent(ctx: MutationCtx, eventId: string, type: string): Promise<boolean> {
  const seen = await ctx.db.query("webhookEvents").withIndex("by_eventId", (q) => q.eq("eventId", eventId)).first();
  if (seen) return false;
  await ctx.db.insert("webhookEvents", { eventId, type, receivedAt: Date.now() });
  return true;
}

/** Chiude il pagamento del portale come incassato. Stesso effetto di «Segna come pagata», ma firmato dal sistema. */
async function settleInvoice(ctx: MutationCtx, invoice: Doc<"invoices">, paidAt: number, stripeRef: string, method: string | undefined, chargedByStripeSubscription: boolean): Promise<void> {
  await closeLinkedDeadlines(ctx, { invoiceId: invoice._id });
  await ctx.db.patch("invoices", invoice._id, { status: "paid", paidAt, stripeRef });
  await audit(ctx, {
    actorType: "system",
    clientId: invoice.clientId,
    action: "invoice.paid_via_stripe",
    resourceType: "invoice",
    resourceId: invoice._id,
    metadata: { amountCents: invoice.amountCents, method: method ?? null },
  });
  if (invoice.visibleToClient) {
    await notify(ctx, "invoice_paid", {
      clientId: invoice.clientId,
      data: { number: invoice.number, amount: formatEuroIt(invoice.amountCents), due: formatDateIt(invoice.dueAt), note: invoice.note ?? "", what: invoice.renewalFor !== undefined ? "pagamento" : "" },
    });
  }
  await afterRenewalSettled(ctx, { ...invoice, status: "paid", paidAt }, { chargedByStripeSubscription });
}

type Money = { amountCents: number; occurredAt: number; stripeRef: string; stripeInvoiceId?: string; method?: string };

/**
 * Crea da sola la registrazione di un pagamento di abbonamento gia' incassato (non e' una fattura fiscale: quella la emette la commercialista).
 * La data di rinnovo avanza solo se l'incasso e' vicino alla scadenza attesa.
 */
async function createPaidRenewal(ctx: MutationCtx, sub: Doc<"subscriptions">, money: Money): Promise<Doc<"invoices">> {
  const near = sub.nextRenewalAt !== undefined && money.occurredAt >= sub.nextRenewalAt - RENEWAL_LEAD_DAYS * DAY_MS && money.occurredAt <= sub.nextRenewalAt + 3 * DAY_MS;
  const number = await renewalInvoiceNumber(ctx, sub._id, money.occurredAt, "PAG");
  const id = await ctx.db.insert("invoices", {
    clientId: sub.clientId,
    subscriptionId: sub._id,
    number,
    issuedAt: money.occurredAt,
    dueAt: money.occurredAt,
    amountCents: money.amountCents,
    currency: "EUR",
    status: "paid",
    paidAt: money.occurredAt,
    note: `Abbonamento «${sub.name}»`,
    visibleToClient: true,
    stripeRef: money.stripeRef,
    renewalFor: near ? sub.nextRenewalAt : undefined,
  });
  const invoice = (await ctx.db.get("invoices", id))!;
  await audit(ctx, { actorType: "system", clientId: sub.clientId, action: "invoice.auto_created_paid", resourceType: "invoice", resourceId: id, metadata: { amountCents: money.amountCents, method: money.method ?? null } });
  await notify(ctx, "invoice_paid", {
    clientId: sub.clientId,
    data: { number, amount: formatEuroIt(money.amountCents), due: formatDateIt(money.occurredAt), note: invoice.note ?? "", what: "pagamento" },
  });
  await afterRenewalSettled(ctx, invoice, { chargedByStripeSubscription: true });
  return invoice;
}

/**
 * Registra un incasso riuscito e, se possibile, lo abbina al pagamento giusto.
 * `target` e' il pagamento atteso (Paga ora) oppure, per gli abbonamenti, si cerca il piu' vecchio ancora aperto con lo stesso importo.
 */
async function recordSuccess(
  ctx: MutationCtx,
  money: Money,
  who: { clientId?: Id<"clients">; subscriptionId?: Id<"subscriptions">; targetInvoiceId?: Id<"invoices"> },
): Promise<void> {
  const already = await ctx.db.query("stripePayments").withIndex("by_stripeRef_and_kind", (q) => q.eq("stripeRef", money.stripeRef).eq("kind", "succeeded")).first();
  if (already) return;

  let invoice: Doc<"invoices"> | null = null;
  if (who.targetInvoiceId) {
    const candidate = await ctx.db.get("invoices", who.targetInvoiceId);
    if (candidate && candidate.clientId === who.clientId && OPEN.has(candidate.status) && candidate.amountCents === money.amountCents) invoice = candidate;
  } else if (who.subscriptionId) {
    const linked = await ctx.db.query("invoices").withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", who.subscriptionId)).take(100);
    const open = linked.filter((i) => OPEN.has(i.status) && i.amountCents === money.amountCents && i.clientId === who.clientId);
    open.sort((a, b) => a.dueAt - b.dueAt);
    invoice = open[0] ?? null;
  }

  // Addebito di un abbonamento senza un pagamento aperto (primo addebito, abbonamento nuovo...): il pagamento si crea da solo, gia' pagato.
  let created: Doc<"invoices"> | null = null;
  if (!invoice && who.subscriptionId && !who.targetInvoiceId) {
    const sub = await ctx.db.get("subscriptions", who.subscriptionId);
    if (sub && sub.clientId === who.clientId && sub.status === "active" && sub.amountCents === money.amountCents) created = await createPaidRenewal(ctx, sub, money);
  }

  await ctx.db.insert("stripePayments", {
    clientId: who.clientId,
    subscriptionId: who.subscriptionId,
    invoiceId: invoice?._id ?? created?._id,
    stripeRef: money.stripeRef,
    stripeInvoiceId: money.stripeInvoiceId,
    amountCents: money.amountCents,
    kind: "succeeded",
    method: money.method,
    occurredAt: money.occurredAt,
  });

  if (invoice) {
    await settleInvoice(ctx, invoice, money.occurredAt, money.stripeRef, money.method, who.subscriptionId !== undefined);
    return;
  }
  if (created) return;

  // Nessun pagamento aperto corrisponde: i soldi sono arrivati, serve una mano.
  await audit(ctx, {
    actorType: "system",
    clientId: who.clientId,
    action: "stripe.payment_unmatched",
    resourceType: "subscription",
    resourceId: who.subscriptionId,
    metadata: { amountCents: money.amountCents },
  });
  const client = who.clientId ? await ctx.db.get("clients", who.clientId) : null;
  const sub = who.subscriptionId ? await ctx.db.get("subscriptions", who.subscriptionId) : null;
  await notify(ctx, "stripe_payment_review", {
    clientId: who.clientId,
    data: { client: client?.displayName ?? "cliente sconosciuto", amount: formatEuroIt(money.amountCents), service: sub?.name ?? "" },
    ctaPath: who.clientId ? `/admin/clients/${who.clientId}` : undefined,
    dedupeSubject: money.stripeRef,
  });
}

/** Cliente del portale dal suo id su Stripe. */
async function clientByCustomer(ctx: MutationCtx, customerId: string | undefined): Promise<Doc<"clients"> | null> {
  if (!customerId) return null;
  return await ctx.db.query("clients").withIndex("by_stripeCustomerId", (q) => q.eq("stripeCustomerId", customerId)).first();
}

const metadataArg = v.object({
  portalInvoiceId: v.optional(v.string()),
  portalSubscriptionId: v.optional(v.string()),
  portalClientId: v.optional(v.string()),
});

/**
 * Checkout completato.
 *  - modalita' "payment" («Paga ora»): se pagato, chiude il pagamento indicato nei metadati (solo se cliente e importo coincidono);
 *  - modalita' "subscription" (addebito automatico): collega l'abbonamento Stripe all'abbonamento del portale.
 * Se il pagamento e' ancora in attesa (SEPA, esito dopo qualche giorno) non fa nulla: arrivera' `async_payment_succeeded`.
 */
export const onCheckoutCompleted = internalMutation({
  args: {
    eventId: v.string(),
    type: v.string(),
    mode: v.string(),
    paymentStatus: v.string(),
    customerId: v.optional(v.string()),
    paymentIntentId: v.optional(v.string()),
    stripeSubscriptionId: v.optional(v.string()),
    amountTotal: v.optional(v.number()),
    currency: v.optional(v.string()),
    createdAt: v.number(),
    metadata: metadataArg,
  },
  handler: async (ctx, args) => {
    if (!(await claimEvent(ctx, args.eventId, args.type))) return { duplicate: true as const };

    const clientId = args.metadata.portalClientId ? ctx.db.normalizeId("clients", args.metadata.portalClientId) : null;
    const client = clientId ? await ctx.db.get("clients", clientId) : null;
    if (!client) return { duplicate: false as const, ignored: true as const };

    if (args.mode === "subscription") {
      const subId = args.metadata.portalSubscriptionId ? ctx.db.normalizeId("subscriptions", args.metadata.portalSubscriptionId) : null;
      const sub = subId ? await ctx.db.get("subscriptions", subId) : null;
      if (!sub || sub.clientId !== client._id || !args.stripeSubscriptionId) return { duplicate: false as const, ignored: true as const };
      await ctx.db.patch("subscriptions", sub._id, { stripeSubscriptionId: args.stripeSubscriptionId });
      if (!client.stripeCustomerId && args.customerId) await ctx.db.patch("clients", client._id, { stripeCustomerId: args.customerId });
      await audit(ctx, { actorType: "system", clientId: client._id, action: "subscription.autocharge_enabled", resourceType: "subscription", resourceId: sub._id });
      return { duplicate: false as const };
    }

    if (args.mode !== "payment") return { duplicate: false as const, ignored: true as const };
    if (args.paymentStatus !== "paid") return { duplicate: false as const, pending: true as const };
    if (args.currency?.toLowerCase() !== "eur" || typeof args.amountTotal !== "number") return { duplicate: false as const, ignored: true as const };
    if (!client.stripeCustomerId && args.customerId) await ctx.db.patch("clients", client._id, { stripeCustomerId: args.customerId });

    const invoiceId = args.metadata.portalInvoiceId ? ctx.db.normalizeId("invoices", args.metadata.portalInvoiceId) : null;
    await recordSuccess(
      ctx,
      { amountCents: args.amountTotal, occurredAt: args.createdAt, stripeRef: args.paymentIntentId ?? args.eventId },
      { clientId: client._id, targetInvoiceId: invoiceId ?? undefined },
    );
    return { duplicate: false as const };
  },
});

/** Addebito di un abbonamento riuscito (`invoice.paid`). Si abbina al pagamento aperto piu' vecchio con lo stesso importo. */
export const onInvoicePaid = internalMutation({
  args: {
    eventId: v.string(),
    stripeInvoiceId: v.string(),
    stripeSubscriptionId: v.optional(v.string()),
    customerId: v.optional(v.string()),
    paymentIntentId: v.optional(v.string()),
    amountPaid: v.number(),
    currency: v.string(),
    paidAt: v.number(),
    method: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!(await claimEvent(ctx, args.eventId, "invoice.paid"))) return { duplicate: true as const };
    if (args.amountPaid <= 0 || args.currency.toLowerCase() !== "eur") return { duplicate: false as const, ignored: true as const };

    const sub = args.stripeSubscriptionId
      ? await ctx.db.query("subscriptions").withIndex("by_stripeSubscriptionId", (q) => q.eq("stripeSubscriptionId", args.stripeSubscriptionId)).first()
      : null;
    const client = sub ? await ctx.db.get("clients", sub.clientId) : await clientByCustomer(ctx, args.customerId);
    await recordSuccess(
      ctx,
      { amountCents: args.amountPaid, occurredAt: args.paidAt, stripeRef: args.paymentIntentId ?? args.stripeInvoiceId, stripeInvoiceId: args.stripeInvoiceId, method: args.method },
      { clientId: client?._id, subscriptionId: sub?._id },
    );
    return { duplicate: false as const };
  },
});

/** Addebito non riuscito (`invoice.payment_failed`): lo si registra e si avvisa l'amministratore. Il cliente NON risulta pagato. */
export const onPaymentFailed = internalMutation({
  args: {
    eventId: v.string(),
    stripeInvoiceId: v.string(),
    stripeSubscriptionId: v.optional(v.string()),
    customerId: v.optional(v.string()),
    amountDue: v.number(),
    reason: v.optional(v.string()),
    occurredAt: v.number(),
  },
  handler: async (ctx, args) => {
    if (!(await claimEvent(ctx, args.eventId, "invoice.payment_failed"))) return { duplicate: true as const };
    const sub = args.stripeSubscriptionId
      ? await ctx.db.query("subscriptions").withIndex("by_stripeSubscriptionId", (q) => q.eq("stripeSubscriptionId", args.stripeSubscriptionId)).first()
      : null;
    const client = sub ? await ctx.db.get("clients", sub.clientId) : await clientByCustomer(ctx, args.customerId);
    const reason = args.reason?.slice(0, 120);
    await ctx.db.insert("stripePayments", {
      clientId: client?._id,
      subscriptionId: sub?._id,
      stripeRef: args.stripeInvoiceId,
      stripeInvoiceId: args.stripeInvoiceId,
      amountCents: args.amountDue,
      kind: "failed",
      failureReason: reason,
      occurredAt: args.occurredAt,
    });
    await audit(ctx, {
      actorType: "system",
      clientId: client?._id,
      action: "stripe.payment_failed",
      resourceType: "subscription",
      resourceId: sub?._id,
      metadata: { amountCents: args.amountDue, reason: reason ?? null },
    });
    await notify(ctx, "stripe_payment_failed", {
      clientId: client?._id,
      data: { client: client?.displayName ?? "cliente sconosciuto", amount: formatEuroIt(args.amountDue), service: sub?.name ?? "", reason: reason ?? "" },
      ctaPath: client ? `/admin/clients/${client._id}` : undefined,
      dedupeSubject: args.eventId,
    });
    return { duplicate: false as const };
  },
});

/**
 * Il cliente ha chiesto l'annullamento dal portale di Stripe: l'amministratore riceve un'email, cosi' sa quando disdire il servizio.
 * NON si annulla nulla nel portale: decide l'amministratore.
 */
export const onCancellationRequested = internalMutation({
  args: { eventId: v.string(), stripeSubscriptionId: v.string(), cancelAt: v.optional(v.number()) },
  handler: async (ctx, args) => {
    if (!(await claimEvent(ctx, args.eventId, "customer.subscription.updated"))) return { duplicate: true as const };
    const sub = await ctx.db.query("subscriptions").withIndex("by_stripeSubscriptionId", (q) => q.eq("stripeSubscriptionId", args.stripeSubscriptionId)).first();
    if (!sub) return { duplicate: false as const, ignored: true as const };
    const client = await ctx.db.get("clients", sub.clientId);
    await audit(ctx, { actorType: "client", clientId: sub.clientId, action: "subscription.cancellation_requested", resourceType: "subscription", resourceId: sub._id, metadata: { endsAt: args.cancelAt ?? null } });
    await notify(ctx, "stripe_subscription_cancel", {
      clientId: sub.clientId,
      data: { state: "requested", client: client?.displayName ?? "Cliente", service: sub.name, endDate: args.cancelAt ? formatDateIt(args.cancelAt) : "" },
      ctaPath: `/admin/clients/${sub.clientId}`,
      dedupeSubject: args.eventId,
    });
    return { duplicate: false as const };
  },
});

/** L'abbonamento su Stripe e' terminato: si scollega dal portale (NON si annulla l'abbonamento del portale: decide l'amministratore) e si avvisa l'amministratore. */
export const onSubscriptionDeleted = internalMutation({
  args: { eventId: v.string(), stripeSubscriptionId: v.string() },
  handler: async (ctx, args) => {
    if (!(await claimEvent(ctx, args.eventId, "customer.subscription.deleted"))) return { duplicate: true as const };
    const sub = await ctx.db.query("subscriptions").withIndex("by_stripeSubscriptionId", (q) => q.eq("stripeSubscriptionId", args.stripeSubscriptionId)).first();
    if (!sub) return { duplicate: false as const, ignored: true as const };
    await ctx.db.patch("subscriptions", sub._id, { stripeSubscriptionId: undefined });
    await audit(ctx, { actorType: "system", clientId: sub.clientId, action: "subscription.autocharge_ended", resourceType: "subscription", resourceId: sub._id });
    const client = await ctx.db.get("clients", sub.clientId);
    await notify(ctx, "stripe_subscription_cancel", {
      clientId: sub.clientId,
      data: { state: "ended", client: client?.displayName ?? "Cliente", service: sub.name, endDate: "" },
      ctaPath: `/admin/clients/${sub.clientId}`,
      dedupeSubject: args.eventId,
    });
    return { duplicate: false as const };
  },
});

/** Non siamo riusciti a spostare l'addebito automatico dopo un pagamento in anticipo: l'amministratore deve controllare per evitare un doppio addebito. */
export const deferFailed = internalMutation({
  args: { subscriptionId: v.id("subscriptions") },
  handler: async (ctx, args): Promise<null> => {
    const sub = await ctx.db.get("subscriptions", args.subscriptionId);
    if (!sub) return null;
    const client = await ctx.db.get("clients", sub.clientId);
    await audit(ctx, { actorType: "system", clientId: sub.clientId, action: "stripe.defer_failed", resourceType: "subscription", resourceId: sub._id });
    await notify(ctx, "stripe_payment_failed", {
      clientId: sub.clientId,
      data: { client: client?.displayName ?? "cliente", amount: formatEuroIt(sub.amountCents), service: sub.name, reason: "Ha pagato in anticipo ma non siamo riusciti a spostare l'addebito automatico: controlla su Stripe per evitare un doppio addebito." },
      ctaPath: `/admin/clients/${sub.clientId}`,
      dedupeSubject: `defer-${sub._id}-${sub.nextRenewalAt ?? 0}`,
    });
    return null;
  },
});

// ---------------------------------------------------------------------------------------------
// Supporto per le azioni (chiamate sul server da stripeActions.ts)
// ---------------------------------------------------------------------------------------------

/** Dati per creare un «Paga ora»: valido solo se l'amministratore lo ha abilitato e il pagamento e' ancora aperto. */
export const payNowContext = internalQuery({
  args: { clientId: v.id("clients"), invoiceId: v.id("invoices") },
  handler: async (ctx, args) => {
    const invoice = await ctx.db.get("invoices", args.invoiceId);
    if (!invoice || invoice.clientId !== args.clientId || !invoice.visibleToClient) return null;
    if (!payNowAllowed(invoice)) return null;
    const client = await ctx.db.get("clients", args.clientId);
    if (!client) return null;
    return {
      number: invoice.number,
      amountCents: invoice.amountCents,
      clientEmail: client.email,
      clientName: client.displayName,
      stripeCustomerId: client.stripeCustomerId ?? null,
    };
  },
});

/** Cliente a cui appartiene il link personale. Nessun errore dettagliato: link non valido = nessun cliente. */
export const clientForToken = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, args): Promise<Id<"clients"> | null> => {
    try {
      return (await resolveLink(ctx, args.token)).clientId;
    } catch {
      return null;
    }
  },
});

/** Come `clientForToken`, ma richiede anche la sessione di sblocco (codice ricevuto via email). */
export const clientForUnlockedToken = internalQuery({
  args: { token: v.string(), unlockToken: v.string() },
  handler: async (ctx, args): Promise<Id<"clients"> | null> => {
    try {
      const link = await resolveLink(ctx, args.token);
      await requireUnlock(ctx, link, args.unlockToken);
      return link.clientId;
    } catch {
      return null;
    }
  },
});

export const rememberCustomer = internalMutation({
  args: { clientId: v.id("clients"), customerId: v.string() },
  handler: async (ctx, args) => {
    const client = await ctx.db.get("clients", args.clientId);
    if (client && !client.stripeCustomerId) await ctx.db.patch("clients", client._id, { stripeCustomerId: args.customerId });
    return null;
  },
});

export const subscriptionContext = internalQuery({
  args: { subscriptionId: v.id("subscriptions") },
  handler: async (ctx, args) => {
    const sub = await ctx.db.get("subscriptions", args.subscriptionId);
    if (!sub) return null;
    const client = await ctx.db.get("clients", sub.clientId);
    if (!client) return null;
    return {
      clientId: client._id,
      clientEmail: client.email,
      clientName: client.displayName,
      stripeCustomerId: client.stripeCustomerId ?? null,
      name: sub.name,
      amountCents: sub.amountCents,
      interval: sub.interval,
      status: sub.status,
      nextRenewalAt: sub.nextRenewalAt ?? null,
      alreadyLinked: sub.stripeSubscriptionId !== undefined,
    };
  },
});

export const customerForPortal = internalQuery({
  args: { clientId: v.id("clients") },
  handler: async (ctx, args) => {
    const client = await ctx.db.get("clients", args.clientId);
    return client?.stripeCustomerId ?? null;
  },
});

// ---------------------------------------------------------------------------------------------
// Amministratore: incassi da abbinare
// ---------------------------------------------------------------------------------------------

/** Incassi riusciti del cliente che non sono ancora stati abbinati a un pagamento del portale. */
export const unmatchedByClient = query({
  args: { clientId: v.id("clients") },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const rows = await ctx.db.query("stripePayments").withIndex("by_clientId", (q) => q.eq("clientId", args.clientId)).order("desc").take(100);
    return rows
      .filter((r) => r.kind === "succeeded" && r.invoiceId === undefined)
      .map((r) => ({ id: r._id, amountCents: r.amountCents, occurredAt: r.occurredAt, method: r.method ?? null }));
  },
});

/** Abbina a mano un incasso di Stripe a un pagamento aperto dello stesso cliente e lo segna come pagato. */
export const matchPayment = mutation({
  args: { paymentId: v.id("stripePayments"), invoiceId: v.id("invoices") },
  handler: async (ctx, args): Promise<null> => {
    const { actorId } = await requireAdmin(ctx);
    const payment = await ctx.db.get("stripePayments", args.paymentId);
    if (!payment || payment.kind !== "succeeded") return fail("NOT_FOUND", "Incasso non trovato.");
    if (payment.invoiceId) return fail("BAD_STATE", "Questo incasso è già abbinato.");
    const invoice = await ctx.db.get("invoices", args.invoiceId);
    if (!invoice || invoice.clientId !== payment.clientId) return fail("NOT_FOUND", "Pagamento non trovato.");
    if (invoice.status === "paid" || invoice.status === "cancelled") return fail("BAD_STATE", "Questo pagamento è già chiuso.");
    if (invoice.amountCents !== payment.amountCents) return fail("BAD_STATE", "L'importo non coincide con l'incasso.");
    await settleInvoice(ctx, invoice, payment.occurredAt, payment.stripeRef, payment.method, payment.subscriptionId !== undefined);
    await ctx.db.patch("stripePayments", payment._id, { invoiceId: invoice._id });
    await audit(ctx, { actorType: "admin", actorId, clientId: invoice.clientId, action: "stripe.payment_matched", resourceType: "invoice", resourceId: invoice._id });
    return null;
  },
});
