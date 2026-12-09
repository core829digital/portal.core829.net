"use client";

import { useAction, useMutation, useQuery } from "convex/react";
import { Copy, Pencil, Plus } from "lucide-react";
import { useState, type FormEvent } from "react";
import { api } from "@convex/_generated/api";
import type { Doc, Id } from "@convex/_generated/dataModel";
import { ConfirmDialog } from "@/components/admin/ConfirmDialog";
import { Field, NativeSelect, TextField } from "@/components/admin/Field";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { errorMessage } from "@/lib/errors";
import { dateInputToTimestamp, formatCents, formatDate, parseEuroToCents, timestampToDateInput, todayInput } from "@/lib/format";
import { intervalLabel, subscriptionStatusLabel } from "@/lib/labels";
import { toast } from "@/lib/toast";

type Subscription = Doc<"subscriptions">;

/** Dati che servono alla finestra di modifica: arrivano sia dalla scheda cliente sia dall'elenco di tutti gli abbonamenti. */
export type EditableSubscription = {
  id: Id<"subscriptions">;
  clientId: Id<"clients">;
  name: string;
  description: string | null;
  projectId: Id<"projects"> | null;
  contractDocumentId: Id<"documents"> | null;
  amountCents: number;
  interval: Subscription["interval"];
  startedAt: number;
  nextRenewalAt: number | null;
  /** Addebito automatico Stripe attivo: importo, periodicita' e rinnovo non si cambiano dal portale. */
  autopay: boolean;
};

function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2).replace(".", ",");
}

/**
 * Modifica di un abbonamento esistente: dati del servizio e dati di rinnovo (importo, periodicita', inizio, prossimo rinnovo).
 * Invia solo i campi cambiati, cosi' il registro attivita' riporta esattamente cosa e' stato modificato.
 */
export function EditSubscriptionDialog({ subscription, onClose }: { subscription: EditableSubscription; onClose: () => void }) {
  const update = useMutation(api.subscriptions.update);
  const projects = useQuery(api.projects.listByClient, { clientId: subscription.clientId });
  const documents = useQuery(api.documents.listByClient, { clientId: subscription.clientId });
  const [pending, setPending] = useState(false);
  const s = subscription;

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const changes: Parameters<typeof update>[0] = { subscriptionId: s.id };

    const name = String(form.get("name") ?? "").trim();
    if (name === "") return void toast.error("Il nome è obbligatorio.");
    if (name !== s.name) changes.name = name;

    const description = String(form.get("description") ?? "").trim();
    if (description !== (s.description ?? "")) changes.description = description === "" ? null : description;

    const projectId = String(form.get("projectId") ?? "");
    if (projectId !== (s.projectId ?? "")) changes.projectId = projectId === "" ? null : (projectId as Id<"projects">);
    const contractDocumentId = String(form.get("contractDocumentId") ?? "");
    if (contractDocumentId !== (s.contractDocumentId ?? "")) {
      changes.contractDocumentId = contractDocumentId === "" ? null : (contractDocumentId as Id<"documents">);
    }

    const startedInput = String(form.get("startedAt") ?? "");
    if (startedInput !== timestampToDateInput(s.startedAt)) {
      const startedAt = dateInputToTimestamp(startedInput);
      if (startedAt === null) return void toast.error("Controlla la data di inizio.");
      changes.startedAt = startedAt;
    }

    if (!s.autopay) {
      const amountCents = parseEuroToCents(String(form.get("amount") ?? ""));
      if (amountCents === null) return void toast.error("Importo non valido. Esempio: 79 oppure 79,00.");
      if (amountCents !== s.amountCents) changes.amountCents = amountCents;

      const interval = form.get("interval");
      if (interval !== "month" && interval !== "year") return;
      if (interval !== s.interval) changes.interval = interval;

      const renewalInput = String(form.get("nextRenewalAt") ?? "");
      if (renewalInput !== timestampToDateInput(s.nextRenewalAt)) {
        if (renewalInput === "") {
          changes.nextRenewalAt = null;
        } else {
          const nextRenewalAt = dateInputToTimestamp(renewalInput);
          if (nextRenewalAt === null) return void toast.error("Controlla la data del prossimo rinnovo.");
          changes.nextRenewalAt = nextRenewalAt;
        }
      }
    }

    if (Object.keys(changes).length === 1) {
      toast.success("Nessuna modifica da salvare.");
      onClose();
      return;
    }
    setPending(true);
    try {
      await update(changes);
      toast.success("Abbonamento aggiornato.");
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Modifica abbonamento</DialogTitle>
          <DialogDescription>Le modifiche sono subito visibili al cliente nel suo spazio. Promemoria e pagamento in attesa del rinnovo seguono la nuova data e il nuovo importo.</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="grid gap-4" noValidate>
          <TextField id="edit-name" name="name" label="Nome" required maxLength={120} defaultValue={s.name} autoFocus />
          <Field id="edit-description" label="Descrizione" hint="Facoltativa.">
            <Textarea id="edit-description" name="description" maxLength={500} rows={2} defaultValue={s.description ?? ""} />
          </Field>
          {s.autopay ? (
            <p className="rounded-lg border bg-muted/40 p-3 text-sm text-muted-foreground">
              Addebito automatico attivo: importo, periodicità e data di rinnovo li gestisce Stripe e non si modificano da qui.
            </p>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField id="edit-amount" name="amount" label="Importo (€)" inputMode="decimal" required defaultValue={centsToInput(s.amountCents)} disabled={s.autopay} />
            <Field id="edit-interval" label="Periodicità">
              <NativeSelect id="edit-interval" name="interval" defaultValue={s.interval} disabled={s.autopay}>
                <option value="month">Mensile</option>
                <option value="year">Annuale</option>
              </NativeSelect>
            </Field>
          </div>
          <div className="grid items-start gap-4 sm:grid-cols-2">
            <TextField id="edit-startedAt" name="startedAt" label="Inizio" type="date" required defaultValue={timestampToDateInput(s.startedAt)} />
            <TextField
              id="edit-nextRenewalAt"
              name="nextRenewalAt"
              label="Prossimo rinnovo"
              type="date"
              defaultValue={timestampToDateInput(s.nextRenewalAt)}
              disabled={s.autopay}
              hint={s.autopay ? undefined : "I rinnovi successivi cadranno nello stesso giorno del mese. Vuoto: nessun rinnovo programmato."}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="edit-projectId" label="Progetto" hint="Facoltativo.">
              <NativeSelect id="edit-projectId" name="projectId" defaultValue={s.projectId ?? ""} key={projects === undefined ? "loading" : "ready"}>
                <option value="">Nessuno</option>
                {(projects ?? []).map((p) => (
                  <option key={p._id} value={p._id}>
                    {p.name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field id="edit-contractDocumentId" label="Contratto" hint="Facoltativo.">
              <NativeSelect id="edit-contractDocumentId" name="contractDocumentId" defaultValue={s.contractDocumentId ?? ""} key={documents === undefined ? "loading" : "ready"}>
                <option value="">Nessuno</option>
                {(documents ?? []).map((d) => (
                  <option key={d._id} value={d._id}>
                    {d.title}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Annulla
            </Button>
            <Button type="submit" disabled={pending || projects === undefined || documents === undefined}>
              {pending ? "Salvataggio…" : "Salva modifiche"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Abbonamento della scheda cliente -> dati per la finestra di modifica. */
function toEditable(s: Subscription): EditableSubscription {
  return {
    id: s._id,
    clientId: s.clientId,
    name: s.name,
    description: s.description ?? null,
    projectId: s.projectId ?? null,
    contractDocumentId: s.contractDocumentId ?? null,
    amountCents: s.amountCents,
    interval: s.interval,
    startedAt: s.startedAt,
    nextRenewalAt: s.nextRenewalAt ?? null,
    autopay: s.stripeSubscriptionId !== undefined,
  };
}

function CreateSubscriptionDialog({ open, onClose, clientId }: { open: boolean; onClose: () => void; clientId: Id<"clients"> }) {
  const create = useMutation(api.subscriptions.create);
  const projects = useQuery(api.projects.listByClient, { clientId });
  const documents = useQuery(api.documents.listByClient, { clientId });
  const [pending, setPending] = useState(false);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const amountCents = parseEuroToCents(String(form.get("amount") ?? ""));
    const startedAt = dateInputToTimestamp(String(form.get("startedAt") ?? ""));
    const renewal = String(form.get("nextRenewalAt") ?? "");
    const nextRenewalAt = renewal === "" ? undefined : (dateInputToTimestamp(renewal) ?? undefined);
    const interval = form.get("interval");
    if (amountCents === null) return void toast.error("Importo non valido. Esempio: 79 oppure 79,00.");
    if (startedAt === null) return void toast.error("Controlla la data di inizio.");
    if (interval !== "month" && interval !== "year") return;
    const description = String(form.get("description") ?? "").trim();
    const projectId = String(form.get("projectId") ?? "");
    const contractDocumentId = String(form.get("contractDocumentId") ?? "");
    setPending(true);
    try {
      await create({
        clientId,
        name: String(form.get("name") ?? ""),
        description: description === "" ? undefined : description,
        projectId: projectId === "" ? undefined : (projectId as Id<"projects">),
        contractDocumentId: contractDocumentId === "" ? undefined : (contractDocumentId as Id<"documents">),
        amountCents,
        interval,
        startedAt,
        nextRenewalAt,
      });
      toast.success("Abbonamento creato.");
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Nuovo abbonamento</DialogTitle>
          <DialogDescription>Ad esempio hosting, manutenzione o assistenza. Il cliente lo vedrà nel suo spazio.</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} className="grid gap-4" noValidate>
          <TextField id="name" label="Nome" required maxLength={120} placeholder="es. Hosting e assistenza" autoFocus />
          <Field id="description" label="Descrizione" hint="Facoltativa.">
            <Textarea id="description" name="description" maxLength={500} rows={2} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField id="amount" label="Importo (€)" inputMode="decimal" required placeholder="79,00" />
            <Field id="interval" label="Periodicità">
              <NativeSelect id="interval" name="interval" defaultValue="year">
                <option value="month">Mensile</option>
                <option value="year">Annuale</option>
              </NativeSelect>
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field id="projectId" label="Progetto" hint="Facoltativo.">
              <NativeSelect id="projectId" name="projectId" defaultValue="">
                <option value="">Nessuno</option>
                {(projects ?? []).map((p) => (
                  <option key={p._id} value={p._id}>
                    {p.name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field id="contractDocumentId" label="Contratto" hint="Facoltativo.">
              <NativeSelect id="contractDocumentId" name="contractDocumentId" defaultValue="">
                <option value="">Nessuno</option>
                {(documents ?? []).map((d) => (
                  <option key={d._id} value={d._id}>
                    {d.title}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <TextField id="startedAt" label="Inizio" type="date" defaultValue={todayInput()} required />
            <TextField id="nextRenewalAt" label="Prossimo rinnovo" type="date" />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Annulla
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Creazione…" : "Crea abbonamento"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function SubscriptionsPanel({ clientId }: { clientId: Id<"clients"> }) {
  const subscriptions = useQuery(api.subscriptions.listByClient, { clientId });
  const setStatus = useMutation(api.subscriptions.setStatus);
  const [createOpen, setCreateOpen] = useState(false);
  const [toCancel, setToCancel] = useState<Subscription | null>(null);
  const [toEdit, setToEdit] = useState<EditableSubscription | null>(null);
  const createAutopayLink = useAction(api.stripeActions.createAutopayLink);
  const [autopay, setAutopay] = useState<{ name: string; url: string } | null>(null);
  const [autopayBusy, setAutopayBusy] = useState<string | null>(null);

  async function makeAutopayLink(s: Subscription) {
    setAutopayBusy(s._id);
    try {
      const { url } = await createAutopayLink({ subscriptionId: s._id });
      setAutopay({ name: s.name, url });
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setAutopayBusy(null);
    }
  }

  async function apply(subscription: Subscription, status: Subscription["status"]) {
    try {
      await setStatus({ subscriptionId: subscription._id, status });
      toast.success(`${subscription.name}: ${subscriptionStatusLabel[status].toLowerCase()}.`);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  }

  return (
    <section aria-labelledby="subs-title" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="subs-title" className="text-lg font-semibold">
          Abbonamenti
        </h2>
        <Button onClick={() => setCreateOpen(true)}>
          <Plus aria-hidden /> Nuovo abbonamento
        </Button>
      </div>
      {subscriptions === undefined ? (
        <Skeleton className="h-32 w-full" />
      ) : subscriptions.length === 0 ? (
        <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">Nessun abbonamento ancora.</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Abbonamento</TableHead>
                <TableHead className="text-right">Importo</TableHead>
                <TableHead>Prossimo rinnovo</TableHead>
                <TableHead>Fatture collegate</TableHead>
                <TableHead>Stato</TableHead>
                <TableHead className="sr-only">Azioni</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {subscriptions.map((s) => (
                <TableRow key={s._id}>
                  <TableCell>
                    <div className="font-medium">{s.name}</div>
                    {s.description ? <div className="text-xs text-muted-foreground">{s.description}</div> : null}
                    {s.projectName || s.contractTitle ? (
                      <div className="text-xs text-muted-foreground">
                        {[s.projectName ? `Progetto: ${s.projectName}` : null, s.contractTitle ? `Contratto: ${s.contractTitle}` : null].filter(Boolean).join(" · ")}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatCents(s.amountCents)} <span className="text-xs text-muted-foreground">{intervalLabel[s.interval]}</span>
                  </TableCell>
                  <TableCell>{formatDate(s.nextRenewalAt)}</TableCell>
                  <TableCell>
                    {s.linkedCount === 0 ? (
                      <span className="text-xs text-muted-foreground">Nessuna</span>
                    ) : (
                      <div className="text-sm">
                        {s.linkedCount}
                        <div className="text-xs text-muted-foreground">
                          {s.openCount > 0 ? `${s.openCount} da saldare (${formatCents(s.openCents)})` : "tutte saldate"}
                          {s.lastPaidAt ? ` · ultimo incasso ${formatDate(s.lastPaidAt)}` : ""}
                        </div>
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    <Badge variant={s.status === "active" ? "default" : "secondary"}>{subscriptionStatusLabel[s.status]}</Badge>
                    {s.stripeSubscriptionId ? <div className="mt-1 text-xs text-muted-foreground">Addebito automatico attivo</div> : null}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap justify-end gap-2">
                      {s.status !== "cancelled" ? (
                        <Button size="sm" variant="outline" onClick={() => setToEdit(toEditable(s))}>
                          <Pencil aria-hidden /> Modifica
                        </Button>
                      ) : null}
                      {s.status === "active" && !s.stripeSubscriptionId ? (
                        <Button size="sm" variant="outline" disabled={autopayBusy === s._id} onClick={() => void makeAutopayLink(s)}>
                          {autopayBusy === s._id ? "Creo il link…" : "Addebito automatico"}
                        </Button>
                      ) : null}
                      {s.status === "active" ? (
                        <Button size="sm" variant="outline" onClick={() => void apply(s, "paused")}>
                          Metti in pausa
                        </Button>
                      ) : null}
                      {s.status === "paused" ? (
                        <Button size="sm" variant="outline" onClick={() => void apply(s, "active")}>
                          Riattiva
                        </Button>
                      ) : null}
                      {s.status !== "cancelled" ? (
                        <Button size="sm" variant="outline" onClick={() => setToCancel(s)}>
                          Annulla
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {createOpen ? <CreateSubscriptionDialog open clientId={clientId} onClose={() => setCreateOpen(false)} /> : null}
      {toEdit ? <EditSubscriptionDialog subscription={toEdit} onClose={() => setToEdit(null)} /> : null}
      <Dialog open={autopay !== null} onOpenChange={(o) => (o ? undefined : setAutopay(null))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Link per l&apos;addebito automatico</DialogTitle>
            <DialogDescription>
              Mandalo al cliente per «{autopay?.name ?? ""}»: sceglie carta o addebito SEPA e autorizza una volta sola. Se l&apos;abbonamento ha una data di rinnovo futura, il primo addebito parte quel giorno.
            </DialogDescription>
          </DialogHeader>
          <input readOnly aria-label="Link per il cliente" value={autopay?.url ?? ""} onFocus={(e) => e.currentTarget.select()} className="w-full rounded-md border bg-background px-3 py-2 text-xs" />
          <DialogFooter>
            <Button
              type="button"
              onClick={async () => {
                if (!autopay) return;
                try {
                  await navigator.clipboard.writeText(autopay.url);
                  toast.success("Link copiato.");
                } catch {
                  toast.error("Copia non riuscita: selezionalo e copialo a mano.");
                }
              }}
            >
              <Copy aria-hidden /> Copia il link
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={toCancel !== null}
        title="Annullare l'abbonamento?"
        description={`«${toCancel?.name ?? ""}» verrà annullato e non sarà più mostrato al cliente. Non si può riattivare: se serve, se ne crea uno nuovo.`}
        confirmLabel="Annulla l'abbonamento"
        destructive
        onCancel={() => setToCancel(null)}
        onConfirm={() => {
          if (toCancel) void apply(toCancel, "cancelled");
          setToCancel(null);
        }}
      />
    </section>
  );
}
