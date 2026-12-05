/**
 * Cassaforte dei link dei clienti. Il token NON si salva mai in chiaro: si cifra con AES-GCM usando una chiave
 * che sta SOLO nelle variabili d'ambiente di Convex (LINK_VAULT_KEY), mai nel database. Chi legge il database
 * senza la chiave vede solo testo illeggibile. Senza chiave la funzione e' spenta (nulla si salva, nulla si mostra).
 */

const MIN_KEY_LENGTH = 16;

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text);
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function importKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`core829-link-vault:${secret}`));
  return await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export function vaultEnabled(secret: string | undefined): secret is string {
  return typeof secret === "string" && secret.length >= MIN_KEY_LENGTH;
}

/** Testo cifrato (iv + dati, in base64). */
export async function sealToken(secret: string, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await importKey(secret), new TextEncoder().encode(token));
  const out = new Uint8Array(iv.length + data.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(data), iv.length);
  return toBase64(out);
}

/** Token in chiaro, oppure null se la chiave e' cambiata o il dato e' alterato. */
export async function openToken(secret: string, sealed: string): Promise<string | null> {
  try {
    const bytes = fromBase64(sealed);
    const iv = bytes.slice(0, 12);
    const data = bytes.slice(12);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await importKey(secret), data);
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}
