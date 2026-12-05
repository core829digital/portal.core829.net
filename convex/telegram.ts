import { v } from "convex/values";
import { env, internalAction } from "./_generated/server";

/**
 * Notifiche dell'amministrazione anche su Telegram (telefono), oltre all'email.
 * TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID: senza, non parte nulla.
 * Per riservatezza il messaggio contiene solo l'oggetto (tipo di evento, nome, servizio) e il link al portale:
 * il testo delle richieste e i dati dei clienti restano nel portale.
 */
export const send = internalAction({
  args: { text: v.string(), url: v.optional(v.string()) },
  handler: async (_ctx, args): Promise<null> => {
    const token = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
    const chatId = (env.TELEGRAM_CHAT_ID ?? "").trim();
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token) || !/^-?\d{1,20}$|^@[A-Za-z0-9_]{5,}$/.test(chatId)) return null;
    const text = `${args.text.slice(0, 600)}${args.url ? `\n${args.url}` : ""}`;
    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) console.error("telegram: risposta", res.status);
    } catch (error) {
      console.error("telegram: invio non riuscito", error instanceof Error ? error.name : "errore");
    }
    return null;
  },
});
