import { describe, expect, it } from "vitest";
import { encodeStripeForm } from "./stripeApi";
import { parseStripeEvent } from "./stripeEvents";
import { signStripeForTest, verifyStripeSignature } from "./stripeSignature";

const SECRET = "whsec_test_secret_value";
const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);

describe("firma dei webhook di Stripe", () => {
  const body = '{"id":"evt_1"}';
  it("accetta una firma valida", async () => {
    const header = await signStripeForTest({ secret: SECRET, body, nowMs: NOW });
    expect(await verifyStripeSignature({ secret: SECRET, header, body, nowMs: NOW })).toBe(true);
  });
  it("rifiuta un corpo modificato, un segreto sbagliato, un'intestazione mancante o malformata", async () => {
    const header = await signStripeForTest({ secret: SECRET, body, nowMs: NOW });
    expect(await verifyStripeSignature({ secret: SECRET, header, body: body + " ", nowMs: NOW })).toBe(false);
    expect(await verifyStripeSignature({ secret: "whsec_altro", header, body, nowMs: NOW })).toBe(false);
    expect(await verifyStripeSignature({ secret: SECRET, header: null, body, nowMs: NOW })).toBe(false);
    expect(await verifyStripeSignature({ secret: SECRET, header: "v1=abcd", body, nowMs: NOW })).toBe(false);
    expect(await verifyStripeSignature({ secret: SECRET, header: `t=${Math.floor(NOW / 1000)},v1=zz`, body, nowMs: NOW })).toBe(false);
    expect(await verifyStripeSignature({ secret: "", header, body, nowMs: NOW })).toBe(false);
  });
  it("rifiuta un messaggio vecchio o dal futuro (anti replay)", async () => {
    const header = await signStripeForTest({ secret: SECRET, body, nowMs: NOW });
    expect(await verifyStripeSignature({ secret: SECRET, header, body, nowMs: NOW + 6 * 60_000 })).toBe(false);
    expect(await verifyStripeSignature({ secret: SECRET, header, body, nowMs: NOW - 6 * 60_000 })).toBe(false);
    expect(await verifyStripeSignature({ secret: SECRET, header, body, nowMs: NOW + 4 * 60_000 })).toBe(true);
  });
  it("accetta se almeno una delle firme multiple e' valida", async () => {
    const good = await signStripeForTest({ secret: SECRET, body, nowMs: NOW });
    const header = `${good.split(",")[0]},v1=${"0".repeat(64)},${good.split(",")[1]}`;
    expect(await verifyStripeSignature({ secret: SECRET, header, body, nowMs: NOW })).toBe(true);
  });
});

describe("codifica delle richieste verso Stripe", () => {
  it("appiattisce oggetti e liste con le chiavi annidate di Stripe", () => {
    const out = decodeURIComponent(
      encodeStripeForm({
        mode: "payment",
        payment_method_types: ["card", "sepa_debit"],
        line_items: [{ quantity: 1, price_data: { currency: "eur", unit_amount: 10700 } }],
        skipped: undefined,
        nothing: null,
      }),
    );
    expect(out).toBe("mode=payment&payment_method_types[0]=card&payment_method_types[1]=sepa_debit&line_items[0][quantity]=1&line_items[0][price_data][currency]=eur&line_items[0][price_data][unit_amount]=10700");
  });
  it("codifica i caratteri speciali", () => {
    expect(encodeStripeForm({ name: "Pagamento n. 1/2026 · CORE829 & C" })).toBe("name=Pagamento%20n.%201%2F2026%20%C2%B7%20CORE829%20%26%20C");
  });
});

describe("lettura degli eventi di Stripe", () => {
  const evt = (type: string, object: object, extra: object = {}) => ({ id: "evt_1", type, created: 1_800_000_000, data: { object }, ...extra });

  it("legge la fattura di un abbonamento nella forma vecchia e in quella nuova", () => {
    const old = parseStripeEvent(evt("invoice.paid", { id: "in_1", subscription: "sub_1", customer: "cus_1", payment_intent: "pi_1", amount_paid: 10700, currency: "eur", status_transitions: { paid_at: 1_800_000_100 } }));
    expect(old).toMatchObject({ kind: "invoicePaid", args: { stripeSubscriptionId: "sub_1", paymentIntentId: "pi_1", amountPaid: 10700, paidAt: 1_800_000_100_000 } });
    const modern = parseStripeEvent(
      evt("invoice.paid", { id: "in_1", customer: "cus_1", parent: { subscription_details: { subscription: "sub_1" } }, payments: { data: [{ payment: { payment_intent: "pi_9" } }] }, amount_paid: 10700, currency: "eur" }),
    );
    expect(modern).toMatchObject({ kind: "invoicePaid", args: { stripeSubscriptionId: "sub_1", paymentIntentId: "pi_9", paidAt: 1_800_000_000_000 } });
  });
  it("legge il checkout con i metadati del portale", () => {
    const e = parseStripeEvent(evt("checkout.session.completed", { mode: "payment", payment_status: "paid", customer: "cus_1", payment_intent: "pi_1", amount_total: 5000, currency: "eur", metadata: { portalInvoiceId: "abc", portalClientId: "def", extra: "x" } }));
    expect(e).toMatchObject({ kind: "checkout", args: { mode: "payment", paymentStatus: "paid", amountTotal: 5000, metadata: { portalInvoiceId: "abc", portalClientId: "def" } } });
  });
  it("ignora eventi sconosciuti, malformati o con importi non validi", () => {
    expect(parseStripeEvent(evt("charge.refunded", {}))).toEqual({ kind: "ignored" });
    expect(parseStripeEvent(null)).toEqual({ kind: "ignored" });
    expect(parseStripeEvent({ id: "e", type: "invoice.paid", created: 1, data: {} })).toEqual({ kind: "ignored" });
    expect(parseStripeEvent(evt("invoice.paid", { id: "in_1", amount_paid: -5, currency: "eur" }))).toEqual({ kind: "ignored" });
    expect(parseStripeEvent(evt("invoice.paid", { id: "in_1", amount_paid: 10.5, currency: "eur" }))).toEqual({ kind: "ignored" });
    expect(parseStripeEvent(evt("invoice.paid", { id: "x".repeat(300), amount_paid: 100, currency: "eur" }))).toEqual({ kind: "ignored" });
  });
});
