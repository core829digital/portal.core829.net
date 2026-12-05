/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { signStripeForTest } from "./lib/stripeSignature";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const WHSEC = "whsec_unit_test_secret";
const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);
const DAY = 86_400_000;
const DEC_11 = Date.UTC(2026, 11, 11);
const JAN_11 = Date.UTC(2027, 0, 11);

const asUser = (t: ReturnType<typeof convexTest>, userId: Id<"users">) =>
  t.withIdentity({ subject: `${userId}|s1`, issuer: "https://test.local", tokenIdentifier: `https://test.local|${userId}|s1` });

async function setup(opts: { autopay?: boolean; renewalAt?: number | null; amountCents?: number } = {}) {
  const t = convexTest(schema, modules);
  await t.run((ctx) => ctx.db.insert("admins", { email: "stefan@core829.net", addedAt: Date.now() }));
  const admin = asUser(t, await t.run((ctx) => ctx.db.insert("users", { email: "stefan@core829.net", emailVerificationTime: Date.now() })));
  const clientId = await t.run((ctx) => ctx.db.insert("clients", { displayName: "Dimitri", contactName: "Dimitri", email: "d@e.it", packageType: "standard", status: "active", stripeCustomerId: "cus_A" }));
  const renewalAt = opts.renewalAt === undefined ? DEC_11 : opts.renewalAt;
  const subId = await admin.mutation(api.subscriptions.create, {
    clientId,
    name: "Servizio mensile",
    amountCents: opts.amountCents ?? 10700,
    interval: "month",
    startedAt: Date.UTC(2026, 10, 11),
    nextRenewalAt: renewalAt ?? undefined,
  });
  if (opts.autopay !== false) await t.run((ctx) => ctx.db.patch("subscriptions", subId, { stripeSubscriptionId: "sub_A" }));
  const invoices = () => t.run((ctx) => ctx.db.query("invoices").collect());
  const sub = () => t.run((ctx) => ctx.db.get("subscriptions", subId));
  const generate = () => t.mutation(internal.reminders.generateRenewalInvoices, {});
  return { t, admin, clientId, subId, invoices, sub, generate };
}

let seq = 0;
const evt = (type: string, object: object) => ({ id: `evt_${++seq}`, type, created: Math.floor(Date.now() / 1000), data: { object } });
const post = async (t: ReturnType<typeof convexTest>, payload: object) => {
  const body = JSON.stringify(payload);
  return t.fetch("/webhooks/stripe", { method: "POST", headers: { "stripe-signature": await signStripeForTest({ secret: WHSEC, body, nowMs: Date.now() }) }, body });
};
const charge = (amount: number, pi = `pi_${++seq}`) => evt("invoice.paid", { id: `in_${++seq}`, subscription: "sub_A", customer: "cus_A", payment_intent: pi, amount_paid: amount, currency: "eur" });

beforeEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
  process.env.ADMIN_EMAILS = "stefan@core829.net";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.STRIPE_WEBHOOK_SECRET;
  delete process.env.ADMIN_EMAILS;
});

describe("pagamento del rinnovo creato in anticipo", () => {
  it("si crea da solo ~12 giorni prima, da pagare, con «Paga ora» attivo; una volta sola", async () => {
    const h = await setup();
    expect(await h.generate()).toEqual({ created: 1 });
    expect(await h.generate()).toEqual({ created: 0 });
    const [inv] = await h.invoices();
    expect(inv).toMatchObject({ status: "sent", amountCents: 10700, dueAt: DEC_11, renewalFor: DEC_11, payNowEnabled: true, visibleToClient: true, subscriptionId: h.subId });
    expect(inv.number).toMatch(/^ABB-20261211-/);
  });

  it("non lo crea se il rinnovo e' ancora lontano, senza data, annullato o se il cliente e' chiuso", async () => {
    expect(await (await setup({ renewalAt: NOW + 30 * DAY })).generate()).toEqual({ created: 0 });
    expect(await (await setup({ renewalAt: null })).generate()).toEqual({ created: 0 });
    const closed = await setup();
    await closed.t.run((ctx) => ctx.db.patch("clients", closed.clientId, { status: "closed" }));
    expect(await closed.generate()).toEqual({ created: 0 });
    const cancelled = await setup();
    await cancelled.admin.mutation(api.subscriptions.setStatus, { subscriptionId: cancelled.subId, status: "cancelled" });
    expect(await cancelled.generate()).toEqual({ created: 0 });
  });

  it("non ne crea un secondo se il rinnovo ha gia' un pagamento collegato (anche fatto a mano)", async () => {
    const h = await setup();
    await h.admin.mutation(api.invoices.create, { clientId: h.clientId, subscriptionId: h.subId, number: "2026/099", issuedAt: NOW, dueAt: DEC_11 + 2 * DAY, amountCents: 10700 });
    expect(await h.generate()).toEqual({ created: 0 });
  });

  it("l'addebito automatico del giorno 11 lo chiude da solo e porta avanti il rinnovo", async () => {
    const h = await setup();
    await h.generate();
    expect((await post(h.t, charge(10700))).status).toBe(200);
    const invoices = await h.invoices();
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ status: "paid", renewalFor: DEC_11 });
    expect((await h.sub())?.nextRenewalAt).toBe(JAN_11);
    const notes = await h.t.run((ctx) => ctx.db.query("notifications").collect());
    expect(notes.some((n) => n.kind === "stripe_payment_review")).toBe(false);
    // L'addebito e' di Stripe stesso: nessuno spostamento da fare.
    const scheduled = await h.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled.some((s) => s.name.includes("deferAutopay"))).toBe(false);
  });

  it("il giorno dopo il cron ne crea uno nuovo per il ciclo successivo (solo quando e' vicino)", async () => {
    const h = await setup();
    await h.generate();
    await post(h.t, charge(10700));
    expect(await h.generate()).toEqual({ created: 0 }); // 11 gennaio e' ancora lontano
    vi.setSystemTime(Date.UTC(2026, 11, 31, 10));
    expect(await h.generate()).toEqual({ created: 1 });
    expect((await h.invoices()).filter((i) => i.status === "sent")[0]).toMatchObject({ dueAt: JAN_11, renewalFor: JAN_11 });
  });
});

describe("incasso senza pagamento aperto: si registra da solo, niente «da abbinare»", () => {
  it("importo uguale all'abbonamento: crea il pagamento gia' pagato, avanza il rinnovo, avvisa il cliente, una sola volta", async () => {
    const h = await setup();
    vi.setSystemTime(DEC_11 + 3_600_000);
    const event = charge(10700, "pi_primo");
    await post(h.t, event);
    await post(h.t, event); // Stripe ripete l'evento
    await post(h.t, charge(10700, "pi_primo")); // stesso incasso, altro evento
    const invoices = await h.invoices();
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ status: "paid", amountCents: 10700, visibleToClient: true, stripeRef: "pi_primo", renewalFor: DEC_11 });
    expect(invoices[0].number).toMatch(/^PAG-20261211-/);
    expect((await h.sub())?.nextRenewalAt).toBe(JAN_11);
    const notes = await h.t.run((ctx) => ctx.db.query("notifications").collect());
    expect(notes.filter((n) => n.kind === "invoice_paid")).toHaveLength(1);
    expect(notes.find((n) => n.kind === "invoice_paid")?.subject).toContain("pagamento PAG-");
    expect(notes.some((n) => n.kind === "stripe_payment_review")).toBe(false);
    expect(await h.admin.query(api.stripe.unmatchedByClient, { clientId: h.clientId })).toHaveLength(0);
  });

  it("incasso lontano dalla scadenza: registrato come pagato ma il rinnovo NON si sposta", async () => {
    const h = await setup({ renewalAt: Date.UTC(2027, 2, 11) });
    await post(h.t, charge(10700));
    const [inv] = await h.invoices();
    expect(inv.status).toBe("paid");
    expect(inv.renewalFor).toBeUndefined();
    expect((await h.sub())?.nextRenewalAt).toBe(Date.UTC(2027, 2, 11));
  });

  it("importo diverso: resta tra gli incassi da abbinare (non si inventa nulla)", async () => {
    const h = await setup();
    await post(h.t, charge(9900));
    expect(await h.invoices()).toHaveLength(0);
    expect(await h.admin.query(api.stripe.unmatchedByClient, { clientId: h.clientId })).toHaveLength(1);
  });
});

describe("pagamento in anticipo («Paga ora») con addebito automatico attivo", () => {
  const payNowEvent = (invoiceId: string, clientId: string) =>
    evt("checkout.session.completed", { mode: "payment", payment_status: "paid", customer: "cus_A", payment_intent: `pi_${++seq}`, amount_total: 10700, currency: "eur", metadata: { portalInvoiceId: invoiceId, portalClientId: clientId } });

  it("chiude il pagamento, porta avanti il rinnovo e sposta su Stripe il prossimo addebito (niente doppio addebito)", async () => {
    const h = await setup();
    await h.generate();
    const [inv] = await h.invoices();
    await post(h.t, payNowEvent(inv._id, h.clientId));
    expect((await h.t.run((ctx) => ctx.db.get("invoices", inv._id)))?.status).toBe("paid");
    expect((await h.sub())?.nextRenewalAt).toBe(JAN_11);
    const scheduled = await h.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const defer = scheduled.find((s) => s.name.includes("deferAutopay"));
    expect(defer?.args[0]).toMatchObject({ subscriptionId: h.subId, stripeSubscriptionId: "sub_A", nextChargeAt: JAN_11 });
  });

  it("senza addebito automatico: avanza il rinnovo e non chiama Stripe", async () => {
    const h = await setup({ autopay: false });
    await h.generate();
    const [inv] = await h.invoices();
    await post(h.t, payNowEvent(inv._id, h.clientId));
    expect((await h.sub())?.nextRenewalAt).toBe(JAN_11);
    const scheduled = await h.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled.some((s) => s.name.includes("deferAutopay"))).toBe(false);
  });

  it("pagato a mano dall'amministratore (bonifico): stesso effetto, anche sullo spostamento dell'addebito", async () => {
    const h = await setup();
    await h.generate();
    const [inv] = await h.invoices();
    await h.admin.mutation(api.invoices.setStatus, { invoiceId: inv._id, status: "paid" });
    expect((await h.sub())?.nextRenewalAt).toBe(JAN_11);
    const scheduled = await h.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(scheduled.some((s) => s.name.includes("deferAutopay"))).toBe(true);
  });

  it("un pagamento singolo (non di rinnovo) non tocca l'abbonamento", async () => {
    const h = await setup();
    const id = await h.admin.mutation(api.invoices.create, { clientId: h.clientId, subscriptionId: h.subId, number: "2026/001", issuedAt: NOW, dueAt: NOW + DAY, amountCents: 5000 });
    await h.admin.mutation(api.invoices.setStatus, { invoiceId: id, status: "sent" });
    await h.admin.mutation(api.invoices.setStatus, { invoiceId: id, status: "paid" });
    expect((await h.sub())?.nextRenewalAt).toBe(DEC_11);
  });
});
