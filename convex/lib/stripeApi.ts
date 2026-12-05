/**
 * Chiamate verso l'API di Stripe (solo `fetch`, nessuna libreria: meno codice di terzi nel portale).
 * Stripe vuole i dati in formato "form" con chiavi annidate, es. `line_items[0][price_data][currency]=eur`.
 */

export type StripeParam = string | number | boolean | undefined | null | StripeParam[] | { [key: string]: StripeParam };

/** Appiattisce un oggetto nel formato che Stripe si aspetta. I valori `undefined`/`null` si saltano. */
export function encodeStripeForm(params: { [key: string]: StripeParam }): string {
  const pairs: string[] = [];
  const walk = (prefix: string, value: StripeParam) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(`${prefix}[${i}]`, item));
    } else if (typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(`${prefix}[${k}]`, v);
    } else {
      pairs.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`);
    }
  };
  for (const [k, v] of Object.entries(params)) walk(k, v);
  return pairs.join("&");
}

export class StripeApiError extends Error {
  constructor(
    readonly status: number,
    readonly stripeCode: string | undefined,
  ) {
    super("Stripe ha rifiutato la richiesta.");
  }
}

/**
 * POST verso Stripe. `idempotencyKey` evita doppioni se la richiesta viene ripetuta.
 * In caso di errore NON si propaga il testo di Stripe (potrebbe contenere dati): solo stato e codice.
 */
export async function stripePost<T>(secretKey: string, path: string, params: { [key: string]: StripeParam }, idempotencyKey?: string): Promise<T> {
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: encodeStripeForm(params),
  });
  const json = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
  if (!response.ok) throw new StripeApiError(response.status, json?.error?.code);
  return json as T;
}
