import { v } from "convex/values";
import { internal } from "./_generated/api";
import { env, internalAction, internalQuery } from "./_generated/server";
import { signWebhook } from "./lib/webhookSignature";

/**
 * Ogni richiesta arrivata dai siti (siteMessages) viene inoltrata, FIRMATA, al CRM b2b.core829.net,
 * dove diventa un lead con fonte «Web · <servizio>». Vedi docs/INTEGRATIONS.md del CRM.
 *  - CRM_LEADS_URL + CRM_LEADS_SECRET: senza, non parte nulla (la richiesta resta comunque nel portale).
 *  - L'id del messaggio firmato è stabile: se il CRM l'ha già ricevuto risponde «duplicate».
 *  - 3 nuovi tentativi (1, 5, 30 minuti) se il CRM non risponde.
 */

export const messageForCrm = internalQuery({
  args: { messageId: v.id("siteMessages") },
  handler: async (ctx, args) => {
    const m = await ctx.db.get("siteMessages", args.messageId);
    if (!m || m.status === "spam") return null;
    return {
      name: m.name,
      email: m.email,
      company: m.company ?? "",
      service: m.service ?? "",
      message: m.message,
      locale: m.locale ?? "",
      origin: originOf(m.message),
    };
  },
});

/** Provenienza leggibile dall'intestazione che le landing mettono in testa al messaggio. */
function originOf(message: string): string {
  const m = /^\[(?:Richiesta|Prenotazione) da ([a-z0-9.-]+)/i.exec(message);
  return m ? m[1] : "core829.net";
}

export const forwardMessage = internalAction({
  args: { messageId: v.id("siteMessages"), attempt: v.optional(v.number()) },
  handler: async (ctx, args): Promise<null> => {
    const url = (env.CRM_LEADS_URL ?? "").trim();
    const secret = (env.CRM_LEADS_SECRET ?? "").trim();
    if (!url.startsWith("https://") || !secret.startsWith("whsec_")) return null;
    const payload = await ctx.runQuery(internal.crmSync.messageForCrm, { messageId: args.messageId });
    if (!payload) return null;
    const body = JSON.stringify(payload);
    const id = `lead_${String(args.messageId).replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 100)}`;
    const attempt = args.attempt ?? 0;
    let ok = false;
    try {
      const headers = await signWebhook({ secret, id, body, nowMs: Date.now() });
      const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(10000) });
      ok = res.ok;
      if (!ok) console.error("crmSync: risposta del CRM", res.status);
    } catch (error) {
      console.error("crmSync: inoltro non riuscito", error instanceof Error ? error.name : "errore");
    }
    if (!ok && attempt < 3) {
      const delays = [60_000, 5 * 60_000, 30 * 60_000];
      await ctx.scheduler.runAfter(delays[attempt], internal.crmSync.forwardMessage, { messageId: args.messageId, attempt: attempt + 1 });
    }
    return null;
  },
});
