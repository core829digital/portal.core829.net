/**
 * Lettura prudente degli eventi di Stripe. Il corpo e' gia' stato verificato dalla firma, ma si controlla comunque
 * ogni campo (tipo e forma) prima di usarlo: un campo inatteso non deve mai far fallire il portale ne' segnare "pagato" per sbaglio.
 *
 * Stripe ha cambiato in parte la forma delle fatture tra una versione dell'API e l'altra (abbonamento e pagamento
 * possono stare in posti diversi): qui si leggono entrambe le forme.
 */

type Json = Record<string, unknown>;

const isObj = (x: unknown): x is Json => typeof x === "object" && x !== null && !Array.isArray(x);
const str = (x: unknown): string | undefined => (typeof x === "string" && x.length > 0 && x.length <= 255 ? x : undefined);
const int = (x: unknown): number | undefined => (typeof x === "number" && Number.isSafeInteger(x) && x >= 0 ? x : undefined);
/** Stripe a volte invia un riferimento come testo, a volte come oggetto espanso con `id`. */
const ref = (x: unknown): string | undefined => (isObj(x) ? str(x.id) : str(x));

export type ParsedStripeEvent =
  | { kind: "checkout"; args: { eventId: string; type: string; mode: string; paymentStatus: string; customerId?: string; paymentIntentId?: string; stripeSubscriptionId?: string; amountTotal?: number; currency?: string; createdAt: number; metadata: { portalInvoiceId?: string; portalSubscriptionId?: string; portalClientId?: string } } }
  | { kind: "invoicePaid"; args: { eventId: string; stripeInvoiceId: string; stripeSubscriptionId?: string; customerId?: string; paymentIntentId?: string; amountPaid: number; currency: string; paidAt: number } }
  | { kind: "paymentFailed"; args: { eventId: string; stripeInvoiceId: string; stripeSubscriptionId?: string; customerId?: string; amountDue: number; reason?: string; occurredAt: number } }
  | { kind: "subscriptionDeleted"; args: { eventId: string; stripeSubscriptionId: string } }
  | { kind: "cancellationRequested"; args: { eventId: string; stripeSubscriptionId: string; cancelAt?: number } }
  | { kind: "ignored" };

export const HANDLED_STRIPE_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "invoice.paid",
  "invoice.payment_failed",
  "customer.subscription.deleted",
  "customer.subscription.updated",
] as const;

function invoiceSubscription(o: Json): string | undefined {
  const direct = ref(o.subscription);
  if (direct) return direct;
  const parent = isObj(o.parent) ? o.parent : undefined;
  const details = parent && isObj(parent.subscription_details) ? parent.subscription_details : undefined;
  return details ? ref(details.subscription) : undefined;
}

function invoicePaymentIntent(o: Json): string | undefined {
  const direct = ref(o.payment_intent);
  if (direct) return direct;
  const payments = isObj(o.payments) ? o.payments : undefined;
  const first = payments && Array.isArray(payments.data) ? payments.data[0] : undefined;
  const payment = isObj(first) && isObj(first.payment) ? first.payment : undefined;
  return payment ? ref(payment.payment_intent) : undefined;
}

export function parseStripeEvent(payload: unknown): ParsedStripeEvent {
  if (!isObj(payload)) return { kind: "ignored" };
  const eventId = str(payload.id);
  const type = str(payload.type);
  const created = int(payload.created);
  const data = isObj(payload.data) ? payload.data : undefined;
  const o = data && isObj(data.object) ? data.object : undefined;
  if (!eventId || !type || created === undefined || !o) return { kind: "ignored" };
  const createdAt = created * 1000;

  if (type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded") {
    const mode = str(o.mode);
    const paymentStatus = str(o.payment_status);
    if (!mode || !paymentStatus) return { kind: "ignored" };
    const md = isObj(o.metadata) ? o.metadata : {};
    return {
      kind: "checkout",
      args: {
        eventId,
        type,
        mode,
        paymentStatus,
        customerId: ref(o.customer),
        paymentIntentId: ref(o.payment_intent),
        stripeSubscriptionId: ref(o.subscription),
        amountTotal: int(o.amount_total),
        currency: str(o.currency),
        createdAt,
        metadata: { portalInvoiceId: str(md.portalInvoiceId), portalSubscriptionId: str(md.portalSubscriptionId), portalClientId: str(md.portalClientId) },
      },
    };
  }

  if (type === "invoice.paid") {
    const stripeInvoiceId = str(o.id);
    const amountPaid = int(o.amount_paid);
    const currency = str(o.currency);
    if (!stripeInvoiceId || amountPaid === undefined || !currency) return { kind: "ignored" };
    const transitions = isObj(o.status_transitions) ? o.status_transitions : undefined;
    const paidAtSeconds = transitions ? int(transitions.paid_at) : undefined;
    return {
      kind: "invoicePaid",
      args: {
        eventId,
        stripeInvoiceId,
        stripeSubscriptionId: invoiceSubscription(o),
        customerId: ref(o.customer),
        paymentIntentId: invoicePaymentIntent(o),
        amountPaid,
        currency,
        paidAt: paidAtSeconds !== undefined ? paidAtSeconds * 1000 : createdAt,
      },
    };
  }

  if (type === "invoice.payment_failed") {
    const stripeInvoiceId = str(o.id);
    const amountDue = int(o.amount_due);
    if (!stripeInvoiceId || amountDue === undefined) return { kind: "ignored" };
    return {
      kind: "paymentFailed",
      args: { eventId, stripeInvoiceId, stripeSubscriptionId: invoiceSubscription(o), customerId: ref(o.customer), amountDue, occurredAt: createdAt },
    };
  }

  // Il cliente chiede l'annullamento dal portale di Stripe (a fine periodo). Si considera SOLO il passaggio a «annullato»,
  // non gli altri aggiornamenti dell'abbonamento (che sono tanti e non ci interessano).
  if (type === "customer.subscription.updated") {
    const id = str(o.id);
    const previous = data && isObj(data.previous_attributes) ? data.previous_attributes : undefined;
    const cancelAtSeconds = int(o.cancel_at);
    const isCancelled = o.cancel_at_period_end === true || cancelAtSeconds !== undefined;
    const justChanged = previous !== undefined && ("cancel_at_period_end" in previous || "cancel_at" in previous);
    if (!id || !isCancelled || !justChanged) return { kind: "ignored" };
    return { kind: "cancellationRequested", args: { eventId, stripeSubscriptionId: id, cancelAt: cancelAtSeconds !== undefined ? cancelAtSeconds * 1000 : undefined } };
  }

  if (type === "customer.subscription.deleted") {
    const id = str(o.id);
    return id ? { kind: "subscriptionDeleted", args: { eventId, stripeSubscriptionId: id } } : { kind: "ignored" };
  }

  return { kind: "ignored" };
}
