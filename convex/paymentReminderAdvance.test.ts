/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const noon = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 11, 0, 0);
const NOW = Date.UTC(2026, 11, 1, 6, 0, 0);

let fetchMock: ReturnType<typeof vi.fn>;
const sent = () => fetchMock.mock.calls.map((c) => JSON.parse(String(c[1].body)) as { to: string[]; subject: string; text: string });
const created: ReturnType<typeof convexTest>[] = [];
const setNow = (iso: string) => vi.setSystemTime(new Date(iso));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  process.env.RESEND_API_KEY = "re_x";
  process.env.AUTH_EMAIL_FROM = "CORE829 <portal@core829.net>";
  process.env.NOTIFY_ADMIN_EMAILS = "stefan@core829.net";
  fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(async () => {
  for (const t of created.splice(0)) await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const k of ["RESEND_API_KEY", "AUTH_EMAIL_FROM", "NOTIFY_ADMIN_EMAILS"]) delete process.env[k];
});

async function setup() {
  vi.setSystemTime(NOW);
  const t = convexTest(schema, modules);
  created.push(t);
  const client = (n: string) => t.run((ctx) => ctx.db.insert("clients", { displayName: `Cliente ${n}`, contactName: n, email: `${n}@esempio.it`, packageType: "standard", status: "active" }));
  const a = await client("a");
  const b = await client("b");
  const inv = (clientId: Id<"clients">, number: string, dueAt: number, extra: object = {}) =>
    t.run((ctx) => ctx.db.insert("invoices", { clientId, number, issuedAt: NOW, dueAt, amountCents: 10_700, currency: "EUR", status: "sent", visibleToClient: true, ...extra }));
  const sub = (clientId: Id<"clients">, name: string, nextRenewalAt: number, extra: object = {}) =>
    t.run((ctx) => ctx.db.insert("subscriptions", { clientId, name, amountCents: 10_700, currency: "EUR", interval: "month", status: "active", startedAt: NOW, nextRenewalAt, ...extra }));
  return { t, a, b, inv, sub };
}
const run = (h: Awaited<ReturnType<typeof setup>>) => h.t.mutation(internal.paymentReminders.runAuto, {});

describe("avviso di pagamento con 10 giorni di anticipo", () => {
  it("avvisa una sola volta, con una sola email per cliente, le scadenze dei prossimi 10 giorni (da dopodomani)", async () => {
    const h = await setup();
    await h.inv(h.a, "F-10", noon(2026, 12, 11)); // tra 10 giorni: si
    await h.inv(h.a, "F-5", noon(2026, 12, 6)); // tra 5 giorni: si
    await h.inv(h.a, "F-FAR", noon(2026, 12, 20)); // oltre i 10 giorni: no (per ora)
    await h.inv(h.a, "F-1", noon(2026, 12, 2)); // domani: lo copre il promemoria del giorno prima
    setNow("2026-12-01T09:35:00Z"); // 10:35 a Roma
    await run(h);
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    const mails = sent().filter((m) => m.to.includes("a@esempio.it"));
    const advance = mails.filter((m) => m.subject.startsWith("Prossima scadenza di pagamento"));
    expect(advance).toHaveLength(1);
    expect(advance[0].text).toContain("F-10");
    expect(advance[0].text).toContain("F-5");
    expect(advance[0].text).not.toContain("F-FAR");
    expect(advance[0].text).not.toContain("F-1 ");
    // seconda e terza esecuzione nello stesso giorno e il giorno dopo: nessun doppione dell'avviso
    setNow("2026-12-01T13:35:00Z");
    await run(h);
    setNow("2026-12-02T09:35:00Z");
    await run(h);
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(sent().filter((m) => m.subject.startsWith("Prossima scadenza di pagamento"))).toHaveLength(1);
  });

  it("la scadenza gia' avvisata a 10 giorni riceve ANCHE il promemoria del giorno prima", async () => {
    const h = await setup();
    await h.inv(h.a, "F-X", noon(2026, 12, 3));
    setNow("2026-12-01T09:35:00Z");
    await run(h);
    setNow("2026-12-02T09:35:00Z");
    await run(h);
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    const subjects = sent().map((m) => m.subject);
    expect(subjects.filter((s) => s.startsWith("Prossima scadenza di pagamento"))).toHaveLength(1);
    expect(subjects.filter((s) => s.startsWith("Promemoria di pagamento"))).toHaveLength(1);
  });

  it("chi ha l'addebito automatico legge che non deve fare nulla, senza l'avviso sui costi aggiuntivi", async () => {
    const h = await setup();
    await h.sub(h.a, "Hosting", noon(2026, 12, 11), { stripeSubscriptionId: "sub_A" });
    await h.sub(h.b, "Server", noon(2026, 12, 11)); // senza addebito automatico
    setNow("2026-12-01T09:35:00Z");
    await run(h);
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    const a = sent().find((m) => m.to.includes("a@esempio.it"));
    const b = sent().find((m) => m.to.includes("b@esempio.it"));
    expect(a?.text).toContain("addebito automatico il 11/12/2026");
    expect(a?.text).toContain("Non devi fare nulla");
    expect(a?.text).not.toContain("costi aggiuntivi");
    expect(b?.text).toContain("scade il 11/12/2026");
    expect(b?.text).toContain("costi aggiuntivi");
  });

  it("rispetta i clienti esclusi, l'interruttore e la finestra oraria; senza la parola «fattura»", async () => {
    const h = await setup();
    await h.inv(h.a, "F-A", noon(2026, 12, 8));
    await h.inv(h.b, "F-B", noon(2026, 12, 8));
    await h.t.run((ctx) => ctx.db.patch("clients", h.a, { notifyEmail: false }));
    setNow("2026-12-01T09:00:00Z"); // 10:00: prima della finestra
    await run(h);
    expect(sent()).toHaveLength(0);
    setNow("2026-12-01T09:35:00Z");
    await run(h);
    await h.t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(sent().filter((m) => m.to.includes("a@esempio.it"))).toHaveLength(0);
    expect(sent().filter((m) => m.to.includes("b@esempio.it"))).toHaveLength(1);
    for (const m of fetchMock.mock.calls.map((c) => JSON.parse(String(c[1].body)) as { subject: string; text: string; html: string })) {
      expect(`${m.subject} ${m.text} ${m.html}`).not.toMatch(/fattur/i);
    }
  });
});
