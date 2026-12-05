# Pagamenti con Stripe

Il portale incassa tramite Stripe (carta e addebito SEPA) e **non** emette fatture: la fattura fiscale la emette la commercialista. Stripe serve a incassare e a far sapere al portale che un pagamento è arrivato.

## Cosa fa
- **Addebito automatico** degli abbonamenti: scheda cliente → Abbonamenti → «Addebito automatico» crea un link da mandare al cliente. Il cliente sceglie carta o SEPA e autorizza una volta sola. Se l'abbonamento ha un «prossimo rinnovo» futuro, il primo addebito parte quel giorno.
- **Incasso abbinato:** a ogni addebito riuscito, il portale segna come pagata la fattura aperta più vecchia dello stesso abbonamento con lo **stesso importo** (la fattura va creata e inviata nel portale con il numero della commercialista).
- **«Paga ora»:** scheda cliente → Fatture → «Attiva «Paga ora»» (solo su fatture da pagare/scadute, minimo 0,50 €). Il cliente vede il pulsante solo se lo attivi tu. Con l'addebito automatico attivo, un pagamento anticipato farà comparire l'addebito successivo tra gli «incassi da abbinare»: va rimborsato a mano su Stripe.
- **Metodo di pagamento:** il cliente cambia carta/IBAN dal portale di Stripe, dopo il codice via email.
- **Annullamento:** quando il cliente annulla dal portale di Stripe, a core829 arriva un'email con il servizio e la data di fine; l'abbonamento nel portale **non** si annulla da solo.
- **Incassi da abbinare / addebiti falliti:** nulla viene segnato «pagato» per errore; l'amministratore riceve un'email e abbina a mano (scheda Fatture del cliente).

## Variabili su Convex (produzione: aggiungere `--prod`)
| Variabile | Valore |
|---|---|
| `STRIPE_SECRET_KEY` | chiave segreta (`sk_...` o chiave limitata `rk_...`). In produzione: **solo chiave live**. Permessi minimi: Clienti (scrittura), Sessioni di Checkout (scrittura), Portale clienti (scrittura). |
| `STRIPE_WEBHOOK_SECRET` | segreto di firma `whsec_...` del webhook (uno diverso per sandbox e live) |
| `SITE_URL` | `https://portal.core829.net` (si possono elencare più indirizzi separati da virgola: il primo è quello usato da Stripe per riportare il cliente) |

Mai chiavi nel repository né in chat.

## Webhook su Stripe
URL: `https://<deployment>.convex.site/webhooks/stripe`. Eventi: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`.

## Portale clienti di Stripe
Impostazioni → Billing → Portale clienti: aggiornamento metodo di pagamento **attivo**, storico fatture attivo, annullamento abbonamento **attivo «a fine periodo»**.

## Come provare (sandbox)
1. Chiavi sandbox su un deployment di sviluppo, webhook sandbox verso quel deployment.
2. Cliente di prova → abbonamento → «Addebito automatico» → pagare con la carta `4242 4242 4242 4242`.
3. Carta rifiutata di prova: `4000 0000 0000 0341`.
4. Poi passare a live con chiavi e webhook live; primo controllo con un pagamento reale da 0,50 € (minimo di Stripe in euro), poi rimborso.

## Contabilità
Il cliente riceve **una sola** fattura: quella fiscale. Disattivare le email di ricevuta/fattura di Stripe verso il cliente (Impostazioni → Billing). Alla commercialista vanno gli estratti dei payout di Stripe per riconciliare gli incassi; le commissioni di Stripe sono fatturate da Stripe Payments Europe (Irlanda).

## Ciclo automatico di un abbonamento (nuovi clienti)

Per ogni cliente con un servizio ricorrente il portale fa tutto da solo. **Tu non crei fatture.**

1. **Crei il cliente** e il suo **abbonamento** (nome, importo, periodicità, *prossimo rinnovo*).
2. **Addebito automatico:** su Abbonamenti clicchi «Addebito automatico» e mandi il link al cliente. Lui inserisce carta o IBAN. Il primo addebito parte alla data del prossimo rinnovo.
3. **~12 giorni prima del rinnovo** il portale crea da solo il pagamento «ABB-…» (da pagare, «Paga ora» già attivo). Il cliente lo vede subito nel portale.
4. **10 giorni prima** il cliente riceve l'email di avviso («Non devi fare nulla» se ha l'addebito automatico); **il giorno prima** il promemoria.
5. **Il giorno del rinnovo** Stripe addebita e il pagamento si segna da solo come **pagato**. Il rinnovo passa al mese successivo e il ciclo riparte.
6. **Se il cliente paga prima** («Paga ora» o bonifico segnato a mano): il pagamento si chiude, il rinnovo avanza e **su Stripe l'addebito automatico viene spostato** al ciclo dopo (nessun doppio addebito). Se lo spostamento non riesce, ricevi un avviso.
7. **Se Stripe incassa e non esiste un pagamento aperto** (es. primo addebito) e l'importo è quello dell'abbonamento, il pagamento «PAG-…» si crea da solo, già pagato. Se l'importo è diverso finisce negli «incassi da abbinare» e ricevi una mail.
8. **La fattura fiscale** resta della commercialista: i pagamenti del portale (ABB/PAG) sono una registrazione per sapere chi ha pagato, non una fattura. Per i clienti si chiamano «Pagamento», non «Fattura».

### Copia delle email ai clienti
Ogni email inviata a un cliente arriva anche in copia nascosta a `hello@core829.net` e agli indirizzi della variabile `NOTIFY_COPY_EMAILS`:

```bash
npx convex env set --prod NOTIFY_COPY_EMAILS contact.core829@gmail.com
```

Nel Centro notifiche resta comunque lo storico di tutto ciò che è stato inviato a ogni cliente.

### Rivedere i link dei clienti (admin)
Nella pagina del cliente → «Link di accesso», il pulsante **Mostra link** riapre il link in qualsiasi momento (copia e «Apri come cliente»). Per sicurezza il token è salvato **cifrato** con una chiave che sta solo nelle variabili di Convex, e ogni visualizzazione viene registrata. Attivazione, una volta sola:

```bash
npx convex env set --prod LINK_VAULT_KEY <frase lunga e casuale, almeno 16 caratteri>
```

I link creati prima dell'attivazione non si possono rivedere (se ne crea uno nuovo e si revoca il vecchio).
