# Notifiche sul telefono e collegamento con il CRM

## Notifiche su Telegram

Tutte le notifiche per l'amministrazione (richieste dai siti e dalle prenotazioni, trattative B2B, firme, …)
arrivano anche su Telegram, oltre all'email. Il messaggio contiene solo l'oggetto (es. «Nuova richiesta ·
E-commerce: Mario Rossi») e il link al portale: il testo delle richieste resta nel portale.
Gli interruttori in *Notifiche* valgono anche per Telegram.

Configurazione (una volta, 5 minuti):

1. In Telegram apri **@BotFather**, scrivi `/newbot`, scegli un nome (es. «CORE829 Notifiche»): ricevi il **token**.
2. Scrivi un messaggio qualsiasi al nuovo bot (oppure aggiungilo a un gruppo del team e scrivi lì).
3. Apri nel browser `https://api.telegram.org/bot<TOKEN>/getUpdates` e copia il numero in `"chat":{"id": …}`.
4. Nel progetto del portale:
   ```bash
   npx convex env set TELEGRAM_BOT_TOKEN '<token>' --prod
   npx convex env set TELEGRAM_CHAT_ID '<id>' --prod
   ```
Senza queste variabili non parte nulla e tutto il resto funziona come prima.

## «Rispondi» nelle email delle richieste

L'email interna per una nuova richiesta dal sito ha come «Rispondi» l'indirizzo di chi ha scritto: si risponde
al cliente direttamente dalla posta.

## Richieste → lead nel CRM (b2b.core829.net)

Ogni richiesta registrata nel portale viene inoltrata, firmata, al CRM, dove diventa un lead con fonte
«Web · <servizio>». Variabili `CRM_LEADS_URL` e `CRM_LEADS_SECRET`: vedi `docs/INTEGRATIONS.md` del CRM
(core829crm-new), che indica anche i segreti delle trattative B2B (`B2B_WEBHOOK_SECRET`).
Se il CRM non risponde si ritenta dopo 1, 5 e 30 minuti; la richiesta resta comunque nel portale.
