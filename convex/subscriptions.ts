import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { audit } from "./lib/audit";
import { requireAdmin } from "./lib/auth";
import { fail } from "./lib/errors";
import { closeLinkedDeadlines } from "./deadlines";
import { assertCents, assertTimestamp, cleanText, invalid } from "./lib/text";
import { subscriptionInterval, subscriptionStatus } from "./lib/validators";
import { STRIPE_MIN_CENTS } from "./lib/stripePay";

const nullableString = v.optional(v.union(v.string(), v.null()));
const nullableNumber = v.optional(v.union(v.number(), v.null()));

/** Progetto e contratto devono appartenere allo stesso cliente dell'abbonamento. */
async function assertSameClientLinks(ctx: QueryCtx, clientId: Id<"clients">, projectId?: Id<"projects"> | null, documentId?: Id<"documents"> | null) {
  if (projectId) {
    const p = await ctx.db.get("projects", projectId);
    if (!p || p.clientId !== clientId) fail("NOT_FOUND", "Progetto non trovato.");
  }
  if (documentId) {
    const d = await ctx.db.get("documents", documentId);
    if (!d || d.clientId !== clientId) fail("NOT_FOUND", "Documento non trovato.");
  }
}

export const create = mutation({
  args: {
    clientId: v.id("clients"),
    name: v.string(),
    description: v.optional(v.string()),
    projectId: v.optional(v.id("projects")),
    contractDocumentId: v.optional(v.id("documents")),
    amountCents: v.number(),
    interval: subscriptionInterval,
    startedAt: v.number(),
    nextRenewalAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const { actorId } = await requireAdmin(ctx);
    const client = await ctx.db.get("clients", args.clientId);
    if (!client) return fail("NOT_FOUND", "Cliente non trovato.");

    await assertSameClientLinks(ctx, args.clientId, args.projectId, args.contractDocumentId);
    const subscriptionId = await ctx.db.insert("subscriptions", {
      clientId: args.clientId,
      projectId: args.projectId,
      contractDocumentId: args.contractDocumentId,
      name: cleanText(args.name, { field: "nome abbonamento", min: 1, max: 120 }),
      description:
        args.description === undefined
          ? undefined
          : cleanText(args.description, { field: "descrizione", max: 500, multiline: true }),
      amountCents: assertCents(args.amountCents),
      currency: "EUR",
      interval: args.interval,
      status: "active",
      startedAt: assertTimestamp(args.startedAt, "data di inizio"),
      nextRenewalAt: args.nextRenewalAt === undefined ? undefined : assertTimestamp(args.nextRenewalAt, "prossimo rinnovo"),
      // I rinnovi seguono il giorno della data di rinnovo indicata, anche se diverso da quello di inizio.
      renewalAnchorDay: args.nextRenewalAt === undefined ? undefined : new Date(args.nextRenewalAt).getUTCDate(),
    });
    await audit(ctx, {
      actorType: "admin",
      actorId,
      clientId: args.clientId,
      action: "subscription.created",
      resourceType: "subscription",
      resourceId: subscriptionId,
      metadata: { amountCents: args.amountCents, interval: args.interval },
    });
    return subscriptionId;
  },
});

export const update = mutation({
  args: {
    subscriptionId: v.id("subscriptions"),
    name: v.optional(v.string()),
    description: nullableString,
    projectId: v.optional(v.union(v.id("projects"), v.null())),
    contractDocumentId: v.optional(v.union(v.id("documents"), v.null())),
    amountCents: v.optional(v.number()),
    interval: v.optional(subscriptionInterval),
    startedAt: v.optional(v.number()),
    nextRenewalAt: nullableNumber,
  },
  handler: async (ctx, args) => {
    const { actorId } = await requireAdmin(ctx);
    const subscription = await ctx.db.get("subscriptions", args.subscriptionId);
    if (!subscription) return fail("NOT_FOUND", "Abbonamento non trovato.");
    if (subscription.status === "cancelled") return fail("BAD_STATE", "Abbonamento già annullato.");

    const patch: Partial<Omit<Doc<"subscriptions">, "_id" | "_creationTime" | "clientId">> = {};
    if (args.name !== undefined) patch.name = cleanText(args.name, { field: "nome abbonamento", min: 1, max: 120 });
    if (args.description !== undefined) {
      patch.description =
        args.description === null ? undefined : cleanText(args.description, { field: "descrizione", max: 500, multiline: true });
    }
    await assertSameClientLinks(ctx, subscription.clientId, args.projectId, args.contractDocumentId);
    if (args.projectId !== undefined) patch.projectId = args.projectId ?? undefined;
    if (args.contractDocumentId !== undefined) patch.contractDocumentId = args.contractDocumentId ?? undefined;
    if (args.amountCents !== undefined) patch.amountCents = assertCents(args.amountCents);
    if (args.interval !== undefined) patch.interval = args.interval;
    if (args.startedAt !== undefined) patch.startedAt = assertTimestamp(args.startedAt, "data di inizio");
    if (args.nextRenewalAt !== undefined) {
      if (args.nextRenewalAt === null) {
        patch.nextRenewalAt = undefined;
        patch.renewalAnchorDay = undefined;
      } else {
        patch.nextRenewalAt = assertTimestamp(args.nextRenewalAt, "prossimo rinnovo");
        // I rinnovi successivi cadono nello stesso giorno del mese della nuova data, non in quello di inizio.
        patch.renewalAnchorDay = new Date(patch.nextRenewalAt).getUTCDate();
      }
    }

    // Con l'addebito automatico attivo importo, periodicita' e data li decide Stripe: cambiarli solo qui
    // mostrerebbe al cliente una scadenza diversa da quella dell'addebito reale.
    if (
      subscription.stripeSubscriptionId !== undefined &&
      ((patch.amountCents !== undefined && patch.amountCents !== subscription.amountCents) ||
        (patch.interval !== undefined && patch.interval !== subscription.interval) ||
        ("nextRenewalAt" in patch && patch.nextRenewalAt !== subscription.nextRenewalAt))
    ) {
      return fail("BAD_STATE", "Addebito automatico attivo: importo, periodicità e data di rinnovo si cambiano su Stripe.");
    }

    const startedAt = patch.startedAt ?? subscription.startedAt;
    const nextRenewalAt = "nextRenewalAt" in patch ? patch.nextRenewalAt : subscription.nextRenewalAt;
    if (nextRenewalAt !== undefined && nextRenewalAt < startedAt) {
      return invalid("nextRenewalAt", "Il prossimo rinnovo non può essere prima della data di inizio.");
    }

    const fields = Object.keys(patch);
    if (fields.length === 0) return null;
    await ctx.db.patch("subscriptions", args.subscriptionId, patch);

    // Il pagamento «da pagare» gia' creato dal sistema per il rinnovo in corso segue la nuova data e il nuovo importo:
    // altrimenti il cliente vedrebbe la vecchia scadenza e, spostando la data, ne arriverebbe un secondo.
    // Quelli gia' scaduti («overdue»), pagati o annullati non si toccano.
    let movedInvoices = 0;
    const oldRenewal = subscription.nextRenewalAt;
    const newAmount = patch.amountCents ?? subscription.amountCents;
    if (oldRenewal !== undefined && nextRenewalAt !== undefined && (nextRenewalAt !== oldRenewal || newAmount !== subscription.amountCents)) {
      const linked = await ctx.db.query("invoices").withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", subscription._id)).take(100);
      for (const invoice of linked) {
        if (invoice.status !== "sent" || invoice.renewalFor !== oldRenewal) continue;
        await ctx.db.patch("invoices", invoice._id, {
          dueAt: nextRenewalAt,
          renewalFor: nextRenewalAt,
          amountCents: newAmount,
          payNowEnabled: invoice.payNowEnabled === true && newAmount >= STRIPE_MIN_CENTS,
        });
        movedInvoices++;
      }
    }

    await audit(ctx, {
      actorType: "admin",
      actorId,
      clientId: subscription.clientId,
      action: "subscription.updated",
      resourceType: "subscription",
      resourceId: args.subscriptionId,
      metadata: { fields: fields.join(","), movedInvoices },
    });
    return null;
  },
});

export const setStatus = mutation({
  args: { subscriptionId: v.id("subscriptions"), status: subscriptionStatus },
  handler: async (ctx, args) => {
    const { actorId } = await requireAdmin(ctx);
    const subscription = await ctx.db.get("subscriptions", args.subscriptionId);
    if (!subscription) return fail("NOT_FOUND", "Abbonamento non trovato.");
    // Un abbonamento annullato non si riattiva: se ne crea uno nuovo.
    if (subscription.status === "cancelled") return fail("BAD_STATE", "Abbonamento già annullato.");
    const patch: Partial<Doc<"subscriptions">> = { status: args.status };
    if (args.status === "cancelled") {
      await closeLinkedDeadlines(ctx, { subscriptionId: subscription._id });
      patch.cancelledAt = Date.now();
      patch.nextRenewalAt = undefined;
    }
    await ctx.db.patch("subscriptions", args.subscriptionId, patch);
    await audit(ctx, {
      actorType: "admin",
      actorId,
      clientId: subscription.clientId,
      action: "subscription.status_changed",
      resourceType: "subscription",
      resourceId: args.subscriptionId,
      metadata: { from: subscription.status, to: args.status },
    });
    return null;
  },
});

export const listByClient = query({
  args: { clientId: v.id("clients") },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const subs = await ctx.db
      .query("subscriptions")
      .withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
      .order("desc")
      .take(100);
    // Pagamenti collegati: quanti, quanti ancora da saldare, ultimo incasso.
    return await Promise.all(
      subs.map(async (s) => {
        const linked = await ctx.db.query("invoices").withIndex("by_subscriptionId", (q) => q.eq("subscriptionId", s._id)).order("desc").take(100);
        const open = linked.filter((i) => i.status === "sent" || i.status === "overdue");
        const project = s.projectId ? await ctx.db.get("projects", s.projectId) : null;
        const contract = s.contractDocumentId ? await ctx.db.get("documents", s.contractDocumentId) : null;
        return {
          ...s,
          projectName: project?.name,
          contractTitle: contract?.title,
          linkedCount: linked.length,
          openCount: open.length,
          openCents: open.reduce((t, i) => t + i.amountCents, 0),
          lastPaidAt: linked.reduce<number | undefined>((m, i) => (i.paidAt !== undefined && (m === undefined || i.paidAt > m) ? i.paidAt : m), undefined),
        };
      }),
    );
  },
});
