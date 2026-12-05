/**
 * Verifica della firma dei webhook di Stripe (intestazione `Stripe-Signature`).
 *
 * Formato: `t=<secondi>,v1=<firma esadecimale>[,v1=<altra firma>]`.
 * La firma e' HMAC-SHA256 del testo `<t>.<corpo>`; la chiave e' il segreto `whsec_...` cosi' com'e' (NON va decodificato).
 *
 * Protezioni (le stesse degli altri webhook del portale):
 *  - si firma il corpo ESATTO ricevuto;
 *  - il timestamp deve essere entro 5 minuti dall'ora attuale (anti replay);
 *  - confronto a tempo costante (`crypto.subtle.verify`);
 *  - qualunque difetto produce lo stesso risultato: chi risponde non rivela cosa e' mancato.
 */

const TOLERANCE_SECONDS = 5 * 60;
const MAX_SIGNATURES = 10;

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function verifyStripeSignature(input: { secret: string; header: string | null; body: string; nowMs: number }): Promise<boolean> {
  const { secret, header, body, nowMs } = input;
  if (!secret || !header) return false;

  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",").slice(0, 20)) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t" && /^\d{1,12}$/.test(value)) timestamp = parseInt(value, 10);
    else if (key === "v1") signatures.push(value);
  }
  if (timestamp === null || signatures.length === 0) return false;
  if (Math.abs(Math.floor(nowMs / 1000) - timestamp) > TOLERANCE_SECONDS) return false;

  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = new TextEncoder().encode(`${timestamp}.${body}`);
  for (const candidate of signatures.slice(0, MAX_SIGNATURES)) {
    const bytes = hexToBytes(candidate);
    if (!bytes) continue;
    if (await crypto.subtle.verify("HMAC", key, bytes as BufferSource, signed)) return true;
  }
  return false;
}

/** Solo per i test: produce l'intestazione che Stripe invierebbe. */
export async function signStripeForTest(input: { secret: string; body: string; nowMs: number }): Promise<string> {
  const t = Math.floor(input.nowMs / 1000);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(input.secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${input.body}`)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${t},v1=${hex}`;
}
