/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { signStripeForTest } from "./lib/stripeSignature";
import fixtures from "../test/fixtures/stripeSandboxEvents.json";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const WHSEC = "whsec_unit_test_secret";
const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);
const DAY = 86_400_000;

const asUser = (t: ReturnType<typeof convexTest>, userId: Id<"users">) =>
  t.withIdentity({ subject: `${userId}|s1`, issuer: "https://test.local", tokenIdentifier: `https://test.local|${userId}|s1` });
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "OK";
  } catch (e) {
    return (e as { data?: { code?: string } }).data?.code ?? `ERR:${String(e).slice(0, 80)}`;
  }
};

async function setup() {
  const t = convexTest(schema, modules);
  await t.run((ctx) => ctx.db.insert("admins", { email: "stefan@core829.net", addedAt: Date.now() }));
  const uid = await t.run((ctx) => ctx.db.insert("users", { email: "stefan@core829.net", emailVerificationTime: Date.now() }));
  const admin = asUser(t, uid);
  const stranger = asUser(t, await t.run((ctx) => ctx.db.insert("users", { email: "altro@esempio.it", emailVerificationTime: Date.now() })));
  const client = (n: string) => t.run((ctx) => ctx.db.insert("clients", { displayName: `Cliente ${n}`, contactName: n, email: `${n}@e.it`, packageType: "standard", status: "active" }));
  const clientA = await client("a");
  const clientB = await client("b");
  const sub = async (clientId: Id<"clients">, amountCents = 10700) => {
    const id = await admin.mutation(api.subscriptions.create, { clientId, name: "Hosting", amountCents, interval: "month", startedAt: NOW });
    await t.run((ctx) => ctx.db.patch("subscriptions", id, { stripeSubscriptionId: "sub_A" }));
    return id;
  };
  /** Pagamento aperto (stato «inviato»). */
  const invoice = async (clientId: Id<"clients">, number: string, amountCents: number, opts: { subscriptionId?: Id<"subscriptions">; dueAt?: number; payNow?: boolean } = {}) => {
    const dueAt = opts.dueAt ?? NOW + DAY;
    const id = await admin.mutation(api.invoices.create, { clientId, number, issuedAt: Math.min(NOW, dueAt), dueAt, amountCents, subscriptionId: opts.subscriptionId });
    await admin.mutation(api.invoices.setStatus, { invoiceId: id, status: "sent" });
    if (opts.payNow) await admin.mutation(api.invoices.setPayNow, { invoiceId: id, enabled: true });
    return id;
  };
  const get = <T extends "invoices" | "subscriptions" | "clients">(table: T, id: Id<T>) => t.run((ctx) => ctx.db.get(table, id));
  return { t, admin, stranger, clientA, clientB, sub, invoice, get };
}

async function post(t: ReturnType<typeof convexTest>, payload: unknown, opts: { secret?: string; header?: string | null; raw?: string } = {}) {
  const body = opts.raw ?? JSON.stringify(payload);
  const header = opts.header === undefined ? await signStripeForTest({ secret: opts.secret ?? WHSEC, body, nowMs: Date.now() }) : opts.header;
  return t.fetch("/webhooks/stripe", { method: "POST", headers: header ? { "stripe-signature": header } : {}, body });
}

let seq = 0;
const evt = (type: string, object: object) => ({ id: `evt_${++seq}`, type, created: Math.floor(Date.now() / 1000), data: { object } });
const checkoutPaid = (clientId: string, invoiceId: string, amount: number, pi = `pi_${++seq}`) =>
  evt("checkout.session.completed", { mode: "payment", payment_status: "paid", customer: "cus_A", payment_intent: pi, amount_total: amount, currency: "eur", metadata: { portalInvoiceId: invoiceId, portalClientId: clientId } });
const subInvoicePaid = (amount: number, pi = `pi_${++seq}`) =>
  evt("invoice.paid", { id: `in_${++seq}`, subscription: "sub_A", customer: "cus_A", payment_intent: pi, amount_paid: amount, currency: "eur" });

beforeEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
  process.env.ADMIN_EMAILS = "stefan@core829.net";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const k of ["STRIPE_WEBHOOK_SECRET", "STRIPE_SECRET_KEY", "SITE_URL", "ADMIN_EMAILS"]) delete process.env[k];
  vi.unstubAllGlobals();
});

describe("/webhooks/stripe: sicurezza", () => {
  it("senza segreto configurato rifiuta tutto (503)", async () => {
    const h = await setup();
    delete process.env.STRIPE_WEBHOOK_SECRET;
    expect((await post(h.t, evt("invoice.paid", {}))).status).toBe(503);
  });
  it("rifiuta firma mancante, sbagliata o corpo modificato (401, nessun dettaglio)", async () => {
    const h = await setup();
    const good = evt("invoice.paid", { id: "in_1", subscription: "sub_A", amount_paid: 10700, currency: "eur" });
    expect((await post(h.t, good, { header: null })).status).toBe(401);
    expect((await post(h.t, good, { secret: "whsec_sbagliato" })).status).toBe(401);
    const header = await signStripeForTest({ secret: WHSEC, body: JSON.stringify(good), nowMs: Date.now() });
    const tampered = await post(h.t, { ...good, id: "evt_manomesso" }, { header });
    expect(tampered.status).toBe(401);
    expect(await tampered.json()).toEqual({ error: "unauthorized" });
  });
  it("accetta (200) e ignora gli eventi che non gestisce", async () => {
    const h = await setup();
    const r = await post(h.t, evt("charge.refunded", {}));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true, ignored: true });
  });
  it("corpo non JSON con firma valida = 400", async () => {
    const h = await setup();
    expect((await post(h.t, null, { raw: "non json" })).status).toBe(400);
  });
});

describe("«Paga ora»: incasso di un pagamento singolo", () => {
  it("segna il pagamento come pagato, registra l'incasso e ricorda il cliente Stripe", async () => {
    const h = await setup();
    const inv = await h.invoice(h.clientA, "F-1", 5000, { payNow: true });
    const r = await post(h.t, checkoutPaid(h.clientA, inv, 5000, "pi_1"));
    expect(r.status).toBe(200);
    const after = await h.get("invoices", inv);
    expect(after?.status).toBe("paid");
    expect(after?.paidAt).toBeDefined();
    expect(after?.stripeRef).toBe("pi_1");
    expect((await h.get("clients", h.clientA))?.stripeCustomerId).toBe("cus_A");
    const rows = await h.t.run((ctx) => ctx.db.query("stripePayments").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "succeeded", amountCents: 5000, invoiceId: inv });
    const logs = await h.t.run((ctx) => ctx.db.query("auditLogs").collect());
    expect(logs.map((l) => l.action)).toContain("invoice.paid_via_stripe");
  });

  it("lo stesso evento ripetuto, o lo stesso incasso con un altro evento, non si registra due volte", async () => {
    const h = await setup();
    const inv = await h.invoice(h.clientA, "F-1", 5000);
    const e = checkoutPaid(h.clientA, inv, 5000, "pi_dup");
    await post(h.t, e);
    await post(h.t, e);
    await post(h.t, { ...e, id: "evt_altro" });
    expect(await h.t.run((ctx) => ctx.db.query("stripePayments").collect())).toHaveLength(1);
  });

  it("pagamento ancora in attesa (SEPA) non chiude nulla; l'esito positivo successivo si", async () => {
    const h = await setup();
    const inv = await h.invoice(h.clientA, "F-1", 5000);
    const pending = evt("checkout.session.completed", { mode: "payment", payment_status: "unpaid", customer: "cus_A", payment_intent: "pi_s", amount_total: 5000, currency: "eur", metadata: { portalInvoiceId: inv, portalClientId: h.clientA } });
    await post(h.t, pending);
    expect((await h.get("invoices", inv))?.status).toBe("sent");
    const ok = evt("checkout.session.async_payment_succeeded", { mode: "payment", payment_status: "paid", customer: "cus_A", payment_intent: "pi_s", amount_total: 5000, currency: "eur", metadata: { portalInvoiceId: inv, portalClientId: h.clientA } });
    await post(h.t, ok);
    expect((await h.get("invoices", inv))?.status).toBe("paid");
  });

  it("importo diverso, cliente diverso o pagamento gia' chiuso: NON segna pagato, l'incasso resta da abbinare e l'amministratore e' avvisato", async () => {
    const h = await setup();
    const a = await h.invoice(h.clientA, "F-1", 5000);
    await post(h.t, checkoutPaid(h.clientA, a, 4000, "pi_diverso")); // importo diverso
    await post(h.t, checkoutPaid(h.clientB, a, 5000, "pi_altrocliente")); // metadati di un altro cliente
    expect((await h.get("invoices", a))?.status).toBe("sent");
    const done = await h.invoice(h.clientA, "F-2", 3000);
    await h.admin.mutation(api.invoices.setStatus, { invoiceId: done, status: "paid" });
    await post(h.t, checkoutPaid(h.clientA, done, 3000, "pi_doppio")); // gia' pagato a mano
    const rows = await h.t.run((ctx) => ctx.db.query("stripePayments").collect());
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.invoiceId === undefined)).toBe(true);
    const unmatched = await h.admin.query(api.stripe.unmatchedByClient, { clientId: h.clientA });
    expect(unmatched.map((u) => u.amountCents).sort()).toEqual([3000, 4000]);
    const notes = await h.t.run((ctx) => ctx.db.query("notifications").collect());
    expect(notes.filter((n) => n.kind === "stripe_payment_review").length).toBeGreaterThan(0);
  });

  it("valuta diversa da EUR o metadati inventati: ignorato", async () => {
    const h = await setup();
    const inv = await h.invoice(h.clientA, "F-1", 5000);
    await post(h.t, evt("checkout.session.completed", { mode: "payment", payment_status: "paid", customer: "cus_A", payment_intent: "pi_usd", amount_total: 5000, currency: "usd", metadata: { portalInvoiceId: inv, portalClientId: h.clientA } }));
    await post(h.t, evt("checkout.session.completed", { mode: "payment", payment_status: "paid", payment_intent: "pi_x", amount_total: 5000, currency: "eur", metadata: { portalInvoiceId: "non-un-id", portalClientId: "nemmeno" } }));
    expect((await h.get("invoices", inv))?.status).toBe("sent");
    expect(await h.t.run((ctx) => ctx.db.query("stripePayments").collect())).toHaveLength(0);
  });
});

describe("addebito automatico degli abbonamenti", () => {
  it("l'attivazione collega l'abbonamento Stripe e il cliente; solo se i metadati sono dello stesso cliente", async () => {
    const h = await setup();
    const subId = await h.admin.mutation(api.subscriptions.create, { clientId: h.clientA, name: "Hosting", amountCents: 10700, interval: "month", startedAt: NOW });
    const forged = evt("checkout.session.completed", { mode: "subscription", payment_status: "paid", customer: "cus_X", subscription: "sub_forged", metadata: { portalSubscriptionId: subId, portalClientId: h.clientB } });
    await post(h.t, forged);
    expect((await h.get("subscriptions", subId))?.stripeSubscriptionId).toBeUndefined();
    await post(h.t, evt("checkout.session.completed", { mode: "subscription", payment_status: "paid", customer: "cus_A", subscription: "sub_A", metadata: { portalSubscriptionId: subId, portalClientId: h.clientA } }));
    expect((await h.get("subscriptions", subId))?.stripeSubscriptionId).toBe("sub_A");
    expect((await h.get("clients", h.clientA))?.stripeCustomerId).toBe("cus_A");
  });

  it("l'addebito mensile chiude il pagamento aperto piu' vecchio con lo stesso importo (Dimitri: 107 €)", async () => {
    const h = await setup();
    const subId = await h.sub(h.clientA);
    const nov = await h.invoice(h.clientA, "F-NOV", 10700, { subscriptionId: subId, dueAt: NOW - DAY });
    const dec = await h.invoice(h.clientA, "F-DEC", 10700, { subscriptionId: subId, dueAt: NOW + 30 * DAY });
    const other = await h.invoice(h.clientA, "F-ALTRO", 9000, { subscriptionId: subId });
    expect((await post(h.t, subInvoicePaid(10700, "pi_m1"))).status).toBe(200);
    expect((await h.get("invoices", nov))?.status).toBe("paid");
    expect((await h.get("invoices", dec))?.status).toBe("sent");
    expect((await h.get("invoices", other))?.status).toBe("sent");
    await post(h.t, subInvoicePaid(10700, "pi_m2"));
    expect((await h.get("invoices", dec))?.status).toBe("paid");
  });

  it("importo diverso da quello dell'abbonamento e nessun pagamento aperto: incasso registrato, da abbinare, amministratore avvisato; poi si abbina a mano", async () => {
    const h = await setup();
    await h.sub(h.clientA);
    await post(h.t, subInvoicePaid(9900, "pi_orfano"));
    const [row] = await h.admin.query(api.stripe.unmatchedByClient, { clientId: h.clientA });
    expect(row.amountCents).toBe(9900);
    const notes = await h.t.run((ctx) => ctx.db.query("notifications").collect());
    expect(notes.some((n) => n.kind === "stripe_payment_review")).toBe(true);

    const later = await h.invoice(h.clientA, "F-TARDI", 9900);
    expect(await code(h.stranger.mutation(api.stripe.matchPayment, { paymentId: row.id, invoiceId: later }))).toBe("FORBIDDEN");
    expect(await code(h.admin.mutation(api.stripe.matchPayment, { paymentId: row.id, invoiceId: await h.invoice(h.clientA, "F-X", 999) }))).toBe("BAD_STATE");
    expect(await code(h.admin.mutation(api.stripe.matchPayment, { paymentId: row.id, invoiceId: later }))).toBe("OK");
    expect((await h.get("invoices", later))?.status).toBe("paid");
    expect(await h.admin.query(api.stripe.unmatchedByClient, { clientId: h.clientA })).toHaveLength(0);
    expect(await code(h.admin.mutation(api.stripe.matchPayment, { paymentId: row.id, invoiceId: later }))).toBe("BAD_STATE");
  });

  it("addebito fallito: NON segna pagato, registra il tentativo e avvisa l'amministratore", async () => {
    const h = await setup();
    const subId = await h.sub(h.clientA);
    const inv = await h.invoice(h.clientA, "F-1", 10700, { subscriptionId: subId });
    await post(h.t, evt("invoice.payment_failed", { id: "in_f", subscription: "sub_A", customer: "cus_A", amount_due: 10700 }));
    expect((await h.get("invoices", inv))?.status).toBe("sent");
    const rows = await h.t.run((ctx) => ctx.db.query("stripePayments").collect());
    expect(rows[0]).toMatchObject({ kind: "failed", amountCents: 10700 });
    const notes = await h.t.run((ctx) => ctx.db.query("notifications").collect());
    expect(notes.some((n) => n.kind === "stripe_payment_failed")).toBe(true);
  });

  it("abbonamento terminato su Stripe: si scollega ma NON si annulla quello del portale; l'amministratore e' avvisato", async () => {
    const h = await setup();
    const subId = await h.sub(h.clientA);
    await post(h.t, evt("customer.subscription.deleted", { id: "sub_A" }));
    const after = await h.get("subscriptions", subId);
    expect(after?.stripeSubscriptionId).toBeUndefined();
    expect(after?.status).toBe("active");
    const notes = await h.t.run((ctx) => ctx.db.query("notifications").collect());
    expect(notes.some((n) => n.kind === "stripe_subscription_cancel" && n.subject.startsWith("Abbonamento terminato"))).toBe(true);
  });

  it("il cliente annulla dal portale di Stripe: email all'amministratore con la data di fine, una sola volta; gli altri aggiornamenti si ignorano", async () => {
    const h = await setup();
    const subId = await h.sub(h.clientA);
    const endSeconds = Math.floor((NOW + 20 * DAY) / 1000);
    const cancel = { ...evt("customer.subscription.updated", { id: "sub_A", cancel_at_period_end: true, cancel_at: endSeconds }), id: "evt_cancel" };
    const withPrev = { ...cancel, data: { object: cancel.data.object, previous_attributes: { cancel_at_period_end: false, cancel_at: null } } };
    expect((await post(h.t, withPrev)).status).toBe(200);
    await post(h.t, withPrev); // ripetuto da Stripe
    const notes = (await h.t.run((ctx) => ctx.db.query("notifications").collect())).filter((n) => n.kind === "stripe_subscription_cancel");
    expect(notes).toHaveLength(1);
    expect(notes[0].subject).toContain("Annullamento abbonamento");
    expect(notes[0].body).toContain("Il servizio resta valido fino al");
    expect((await h.get("subscriptions", subId))?.stripeSubscriptionId).toBe("sub_A"); // non si tocca nulla
    // aggiornamento qualunque (es. cambio carta) o abbonamento gia' annullato: nessuna email
    await post(h.t, { ...evt("customer.subscription.updated", { id: "sub_A", cancel_at_period_end: true }), data: { object: { id: "sub_A", cancel_at_period_end: true }, previous_attributes: { default_payment_method: "pm_x" } } });
    await post(h.t, evt("customer.subscription.updated", { id: "sub_A", cancel_at_period_end: false }));
    expect((await h.t.run((ctx) => ctx.db.query("notifications").collect())).filter((n) => n.kind === "stripe_subscription_cancel")).toHaveLength(1);
  });
});

describe("regole del pulsante «Paga ora»", () => {
  it("compare solo se l'amministratore lo abilita e il pagamento e' aperto (anche con addebito automatico attivo)", async () => {
    const h = await setup();
    const { token } = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientA, ttlDays: 7 });
    const view = async () => (await h.t.query(api.portal.overview, { token })).billing.invoices;
    const plain = await h.invoice(h.clientA, "F-1", 5000);
    expect((await view()).find((i) => i.id === plain)?.payNow).toBe(false); // default: nessun pulsante
    await h.admin.mutation(api.invoices.setPayNow, { invoiceId: plain, enabled: true });
    expect((await view()).find((i) => i.id === plain)?.payNow).toBe(true);
    await h.admin.mutation(api.invoices.setPayNow, { invoiceId: plain, enabled: false });
    expect((await view()).find((i) => i.id === plain)?.payNow).toBe(false);

    const subId = await h.sub(h.clientA); // addebito automatico attivo
    const covered = await h.invoice(h.clientA, "F-2", 10700, { subscriptionId: subId });
    expect((await view()).find((i) => i.id === covered)?.payNow).toBe(false); // serve comunque l'ok dell'amministratore
    await h.admin.mutation(api.invoices.setPayNow, { invoiceId: covered, enabled: true });
    expect((await view()).find((i) => i.id === covered)?.payNow).toBe(true); // con l'ok vale anche con l'addebito automatico

    await h.admin.mutation(api.invoices.setStatus, { invoiceId: covered, status: "paid" });
    expect((await view()).find((i) => i.id === covered)?.payNow).toBe(false);
  });

  it("solo l'amministratore lo decide; non si abilita sotto 0,50 € ne' su un pagamento chiuso", async () => {
    const h = await setup();
    const inv = await h.invoice(h.clientA, "F-1", 5000);
    expect(await code(h.stranger.mutation(api.invoices.setPayNow, { invoiceId: inv, enabled: true }))).toBe("FORBIDDEN");
    expect(await code(h.t.mutation(api.invoices.setPayNow, { invoiceId: inv, enabled: true }))).toBe("UNAUTHENTICATED");
    const tiny = await h.invoice(h.clientA, "F-2", 10);
    expect(await code(h.admin.mutation(api.invoices.setPayNow, { invoiceId: tiny, enabled: true }))).toBe("BAD_STATE");
    await h.admin.mutation(api.invoices.setStatus, { invoiceId: inv, status: "paid" });
    expect(await code(h.admin.mutation(api.invoices.setPayNow, { invoiceId: inv, enabled: true }))).toBe("BAD_STATE");
  });

  it("la risposta al cliente non contiene mai ID Stripe", async () => {
    const h = await setup();
    await h.sub(h.clientA);
    await h.t.run((ctx) => ctx.db.patch("clients", h.clientA, { stripeCustomerId: "cus_SEGRETO" }));
    const { token } = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientA, ttlDays: 7 });
    const json = JSON.stringify(await h.t.query(api.portal.overview, { token }));
    expect(json).not.toContain("cus_");
    expect(json).not.toContain("sub_A");
    expect(json).toContain('"canManagePayment":true');
  });
});

describe("azioni verso Stripe (con Stripe simulato)", () => {
  const mockStripe = (responder: (url: string, body: string) => object) => {
    const fn = vi.fn(async (url: string, init: { body: string }) => new Response(JSON.stringify(responder(url, init.body)), { status: 200 }));
    vi.stubGlobal("fetch", fn);
    return fn;
  };

  it("«Paga ora» crea la sessione con importo e metadati presi dal database, e rifiuta pagamenti non abilitati", async () => {
    const h = await setup();
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
    process.env.SITE_URL = "https://portal.core829.net";
    const { token } = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientA, ttlDays: 7 });
    const enabled = await h.invoice(h.clientA, "F-OK", 5000, { payNow: true });
    const disabled = await h.invoice(h.clientA, "F-NO", 5000);
    const fn = mockStripe((url) => (url.endsWith("/customers") ? { id: "cus_NEW" } : { url: "https://checkout.stripe.com/c/pay/cs_test_1" }));

    expect(await code(h.t.action(api.stripeActions.createPayNowSession, { token, invoiceId: disabled }))).toBe("BAD_STATE");
    expect(fn).not.toHaveBeenCalled();

    const res = await h.t.action(api.stripeActions.createPayNowSession, { token, invoiceId: enabled });
    expect(res.url).toBe("https://checkout.stripe.com/c/pay/cs_test_1");
    const sessionCall = fn.mock.calls.find((c) => String(c[0]).endsWith("/checkout/sessions"));
    const sent = decodeURIComponent(String(sessionCall?.[1].body));
    expect(sent).toContain("mode=payment");
    expect(sent).toContain("line_items[0][price_data][unit_amount]=5000");
    expect(sent).toContain(`metadata[portalInvoiceId]=${enabled}`);
    expect(sent).toContain("customer=cus_NEW");
    expect((await h.get("clients", h.clientA))?.stripeCustomerId).toBe("cus_NEW");
  });

  it("«Paga ora» con link non valido o senza chiave Stripe non chiama Stripe", async () => {
    const h = await setup();
    const inv = await h.invoice(h.clientA, "F-1", 5000, { payNow: true });
    const { token } = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientA, ttlDays: 7 });
    const fn = mockStripe(() => ({}));
    expect(await code(h.t.action(api.stripeActions.createPayNowSession, { token, invoiceId: inv }))).toBe("BAD_STATE"); // senza chiave
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
    process.env.SITE_URL = "https://portal.core829.net";
    expect(await code(h.t.action(api.stripeActions.createPayNowSession, { token: "x".repeat(43), invoiceId: inv }))).toBe("INVALID_LINK");
    // Un cliente non puo' pagare il pagamento di un altro cliente.
    const other = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientB, ttlDays: 7 });
    expect(await code(h.t.action(api.stripeActions.createPayNowSession, { token: other.token, invoiceId: inv }))).toBe("BAD_STATE");
    expect(fn).not.toHaveBeenCalled();
  });

  it("il link per l'addebito automatico lo crea solo l'amministratore e fissa il primo addebito alla data di rinnovo", async () => {
    const h = await setup();
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
    process.env.SITE_URL = "https://portal.core829.net";
    const renewal = NOW + 20 * DAY;
    const subId = await h.admin.mutation(api.subscriptions.create, { clientId: h.clientA, name: "Hosting", amountCents: 10700, interval: "month", startedAt: NOW, nextRenewalAt: renewal });
    const fn = mockStripe((url) => (url.endsWith("/customers") ? { id: "cus_NEW" } : { url: "https://checkout.stripe.com/c/pay/cs_test_2" }));
    expect(await code(h.stranger.action(api.stripeActions.createAutopayLink, { subscriptionId: subId }))).toBe("FORBIDDEN");
    expect(fn).not.toHaveBeenCalled();
    const res = await h.admin.action(api.stripeActions.createAutopayLink, { subscriptionId: subId });
    expect(res.url).toContain("checkout.stripe.com");
    const sent = decodeURIComponent(String(fn.mock.calls.find((c) => String(c[0]).endsWith("/checkout/sessions"))?.[1].body));
    expect(sent).toContain("mode=subscription");
    expect(sent).toContain("line_items[0][price_data][recurring][interval]=month");
    expect(sent).toContain("line_items[0][price_data][unit_amount]=10700");
    expect(sent).toContain(`subscription_data[billing_cycle_anchor]=${Math.floor(renewal / 1000)}`);
    expect(sent).toContain("subscription_data[proration_behavior]=none");
  });

  it("con piu' indirizzi in SITE_URL, Stripe riporta il cliente al primo (quello ufficiale)", async () => {
    const h = await setup();
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
    process.env.SITE_URL = "https://portal.core829.net, https://portal-core829-net.vercel.app";
    const { token } = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientA, ttlDays: 7 });
    const inv = await h.invoice(h.clientA, "F-1", 5000, { payNow: true });
    const fn = mockStripe((url) => (url.endsWith("/customers") ? { id: "cus_NEW" } : { url: "https://checkout.stripe.com/c/pay/cs_test_3" }));
    await h.t.action(api.stripeActions.createPayNowSession, { token, invoiceId: inv });
    const sent = decodeURIComponent(String(fn.mock.calls.find((c) => String(c[0]).endsWith("/checkout/sessions"))?.[1].body));
    expect(sent).toContain("success_url=https://portal.core829.net/c?pagamento=ok");
    expect(sent).not.toContain("vercel.app");
  });

  it("il portale di Stripe richiede il codice di sblocco e un cliente gia' presente su Stripe", async () => {
    const h = await setup();
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
    process.env.SITE_URL = "https://portal.core829.net";
    const { token } = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientA, ttlDays: 7 });
    const fn = mockStripe(() => ({ url: "https://billing.stripe.com/p/session/x" }));
    expect(await code(h.t.action(api.stripeActions.createCustomerPortalSession, { token, unlockToken: "y".repeat(43) }))).toBe("UNLOCK_REQUIRED");
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("eventi REALI di Stripe (sandbox) attraverso il webhook", () => {
  /** Eventi catturati da Stripe in modalita' sandbox: stessa forma che ricevera' il portale in produzione. */
  const real = fixtures as unknown as { invoicePaid: object; cancel: object; failed: object; subscriptionIdOk: string; subscriptionIdKo: string };

  it("addebito mensile reale da 107 €: la fattura aperta dell'abbonamento passa a «Pagata»", async () => {
    const h = await setup();
    const subId = await h.sub(h.clientA);
    await h.t.run((ctx) => ctx.db.patch("subscriptions", subId, { stripeSubscriptionId: real.subscriptionIdOk }));
    const inv = await h.invoice(h.clientA, "F-REALE", 10700, { subscriptionId: subId });
    expect((await post(h.t, real.invoicePaid)).status).toBe(200);
    const after = await h.get("invoices", inv);
    expect(after?.status).toBe("paid");
    expect(after?.stripeRef).toMatch(/^(pi|in)_/);
    expect(await h.t.run((ctx) => ctx.db.query("stripePayments").collect())).toHaveLength(1);
  });

  it("addebito rifiutato reale: la fattura resta da pagare e l'amministratore e' avvisato", async () => {
    const h = await setup();
    const subId = await h.sub(h.clientA);
    await h.t.run((ctx) => ctx.db.patch("subscriptions", subId, { stripeSubscriptionId: real.subscriptionIdKo }));
    const inv = await h.invoice(h.clientA, "F-RIFIUTO", 10700, { subscriptionId: subId });
    expect((await post(h.t, real.failed)).status).toBe(200);
    expect((await h.get("invoices", inv))?.status).toBe("sent");
    const notes = await h.t.run((ctx) => ctx.db.query("notifications").collect());
    expect(notes.some((n) => n.kind === "stripe_payment_failed")).toBe(true);
  });

  it("annullamento reale a fine periodo: email all'amministratore con la data", async () => {
    const h = await setup();
    const subId = await h.sub(h.clientA);
    await h.t.run((ctx) => ctx.db.patch("subscriptions", subId, { stripeSubscriptionId: real.subscriptionIdOk }));
    expect((await post(h.t, real.cancel)).status).toBe(200);
    const note = (await h.t.run((ctx) => ctx.db.query("notifications").collect())).find((n) => n.kind === "stripe_subscription_cancel");
    expect(note?.subject).toContain("Annullamento abbonamento");
    expect(note?.body).toMatch(/Il servizio resta valido fino al \d{2}\/\d{2}\/\d{4}/);
  });
});
