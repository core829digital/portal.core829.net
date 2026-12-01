"use client";

import { useQuery } from "convex/react";
import { useState } from "react";
import { api } from "@convex/_generated/api";
import { PageHeader } from "@/components/dash/DashShell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDateTime } from "@/lib/format";

type Filter = "active" | "unsubscribed" | "all";
const FILTERS: { value: Filter; label: string }[] = [
  { value: "active", label: "Attivi" },
  { value: "unsubscribed", label: "Disiscritti" },
  { value: "all", label: "Tutti" },
];

/** Iscritti alla newsletter di core829.net (doppio consenso già verificato dal sito). Sola lettura: l'invio delle email resta su Resend. */
export function SiteSubscribers() {
  const [filter, setFilter] = useState<Filter>("active");
  const data = useQuery(api.site.subscribers, filter === "all" ? {} : { status: filter });

  return (
    <>
      <PageHeader
        kicker="Sito core829.net"
        title="Iscritti newsletter"
        description="Chi si è iscritto dal sito (footer, blog, pagina newsletter) e ha confermato l'email. Chi si disiscrive resta in elenco come «disiscritto»: non va più contattato."
      />
      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label="Filtro" className="flex flex-wrap gap-1.5">
          {FILTERS.map((f) => (
            <Button key={f.value} size="sm" variant={filter === f.value ? "default" : "outline"} aria-pressed={filter === f.value} onClick={() => setFilter(f.value)}>
              {f.label}
            </Button>
          ))}
        </div>
        {data ? (
          <p className="text-sm text-muted-foreground">
            {data.totals.active}
            {data.totals.capped ? "+" : ""} attivi · {data.totals.unsubscribed}
            {data.totals.capped ? "+" : ""} disiscritti
          </p>
        ) : null}
      </div>
      {data === undefined ? (
        <Skeleton className="h-40 w-full rounded-2xl" />
      ) : data.items.length === 0 ? (
        <p className="rounded-2xl border border-dashed bg-card p-8 text-center text-sm text-muted-foreground">Nessun iscritto in questo elenco.</p>
      ) : (
        <ul className="divide-y rounded-2xl bg-card ring-1 ring-foreground/10 shadow-(--shadow-soft)">
          {data.items.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
              <span className="font-medium">{s.email}</span>
              <Badge variant={s.status === "active" ? "default" : "secondary"}>{s.status === "active" ? "Attivo" : "Disiscritto"}</Badge>
              {s.source ? <span className="text-xs text-muted-foreground">da {s.source}</span> : null}
              <span className="ml-auto text-xs text-muted-foreground">
                {s.status === "active" ? `iscritto il ${formatDateTime(s.confirmedAt)}` : `disiscritto il ${formatDateTime(s.unsubscribedAt ?? s.confirmedAt)}`}
                {s.locale ? ` · ${s.locale}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
