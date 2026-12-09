/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const ADMIN_EMAIL = "stefan@core829.net";
const d = (y: number, m: number, day: number, h = 0) => Date.UTC(y, m - 1, day, h);

async function setup() {
  const t = convexTest(schema, modules);
  const { adminUserId, clientId } = await t.run(async (ctx) => {
    await ctx.db.insert("admins", { email: ADMIN_EMAIL, addedAt: Date.now() });
    const adminUserId = await ctx.db.insert("users", { email: ADMIN_EMAIL, emailVerificationTime: Date.now() });
    const clientId = await ctx.db.insert("clients", { displayName: "DBYoung (Dimitri)", contactName: "Dimitri", email: "dimitri@esempio.it", packageType: "custom", status: "active" });
    return { adminUserId, clientId };
  });
  const admin = t.withIdentity({ subject: `${adminUserId}|session-1`, issuer: "https://test.local", tokenIdentifier: `https://test.local|${adminUserId}|session-1` });
  return { t, admin, clientId };
}

async function makeSub(t: ReturnType<typeof convexTest>, clientId: Id<"clients">, extra: Record<string, unknown> = {}) {
  return t.run((ctx) =>
    ctx.db.insert("subscriptions", {
      clientId,
      name: "Pagamento mensile dbyoung.it",
      amountCents: 10700,
      currency: "EUR",
      interval: "month",
      status: "active",
      startedAt: d(2026, 11, 11, 11),
      nextRenewalAt: d(2026, 12, 11, 11),
      ...extra,
    }),
  );
}

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; message?: string } | "OK"> {
  try {
    await promise;
    return "OK";
  } catch (e) {
    return (e as { data?: { code?: string; message?: string } }).data ?? { message: String(e) };
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(d(2026, 12, 9, 10));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("modifica dei dati di rinnovo", () => {
  it("l'amministratore cambia data, importo, periodicita' e inizio", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId);
    await admin.mutation(api.subscriptions.update, {
      subscriptionId: id,
      amountCents: 12000,
      interval: "year",
      startedAt: d(2026, 11, 1, 11),
      nextRenewalAt: d(2026, 12, 20, 11),
    });
    const sub = await t.run((ctx) => ctx.db.get("subscriptions", id));
    expect(sub).toMatchObject({ amountCents: 12000, interval: "year", startedAt: d(2026, 11, 1, 11), nextRenewalAt: d(2026, 12, 20, 11), renewalAnchorDay: 20 });
  });

  it("dopo la modifica i rinnovi successivi restano nel nuovo giorno del mese", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId); // iniziato l'11
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, nextRenewalAt: d(2026, 12, 20, 11) });
    vi.setSystemTime(d(2026, 12, 22, 6)); // scaduto da piu' di un giorno
    expect(await t.mutation(internal.reminders.run, {})).toEqual({ advanced: 1 });
    expect((await t.run((ctx) => ctx.db.get("subscriptions", id)))?.nextRenewalAt).toBe(d(2027, 1, 20));
  });

  it("dal giorno 31 i mesi corti non spostano per sempre il rinnovo", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId);
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, nextRenewalAt: d(2027, 1, 31, 11) });
    vi.setSystemTime(d(2027, 2, 2, 6));
    await t.mutation(internal.reminders.run, {});
    expect((await t.run((ctx) => ctx.db.get("subscriptions", id)))?.nextRenewalAt).toBe(d(2027, 2, 28));
    vi.setSystemTime(d(2027, 3, 2, 6));
    await t.mutation(internal.reminders.run, {});
    expect((await t.run((ctx) => ctx.db.get("subscriptions", id)))?.nextRenewalAt).toBe(d(2027, 3, 31));
  });

  it("senza modifiche manuali resta il giorno della data di inizio (dati esistenti invariati)", async () => {
    const { t, clientId } = await setup();
    const id = await makeSub(t, clientId, { nextRenewalAt: d(2026, 11, 11, 11) });
    await t.mutation(internal.reminders.run, {});
    expect((await t.run((ctx) => ctx.db.get("subscriptions", id)))?.nextRenewalAt).toBe(d(2026, 12, 11));
  });

  it("svuotare il rinnovo toglie anche il giorno di riferimento", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId);
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, nextRenewalAt: d(2026, 12, 20, 11) });
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, nextRenewalAt: null });
    const sub = await t.run((ctx) => ctx.db.get("subscriptions", id));
    expect(sub?.nextRenewalAt).toBeUndefined();
    expect(sub?.renewalAnchorDay).toBeUndefined();
  });

  it("il rinnovo non puo' essere prima dell'inizio", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId);
    expect(await errorOf(admin.mutation(api.subscriptions.update, { subscriptionId: id, nextRenewalAt: d(2026, 10, 1, 11) }))).toMatchObject({ code: "VALIDATION" });
    expect(await errorOf(admin.mutation(api.subscriptions.update, { subscriptionId: id, startedAt: d(2027, 1, 1, 11) }))).toMatchObject({ code: "VALIDATION" });
    expect((await t.run((ctx) => ctx.db.get("subscriptions", id)))?.nextRenewalAt).toBe(d(2026, 12, 11, 11));
  });

  it("con l'addebito automatico Stripe importo, periodicita' e rinnovo sono bloccati, il resto no", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId, { stripeSubscriptionId: "sub_test_1" });
    for (const change of [{ amountCents: 9900 }, { interval: "year" as const }, { nextRenewalAt: d(2026, 12, 20, 11) }, { nextRenewalAt: null }]) {
      expect(await errorOf(admin.mutation(api.subscriptions.update, { subscriptionId: id, ...change }))).toMatchObject({ code: "BAD_STATE" });
    }
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, name: "Hosting dbyoung.it", startedAt: d(2026, 11, 10, 11) });
    expect(await t.run((ctx) => ctx.db.get("subscriptions", id))).toMatchObject({ name: "Hosting dbyoung.it", startedAt: d(2026, 11, 10, 11), amountCents: 10700, nextRenewalAt: d(2026, 12, 11, 11) });
  });

  it("solo l'amministratore puo' modificare, e gli abbonamenti annullati restano chiusi", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId);
    expect(await errorOf(t.mutation(api.subscriptions.update, { subscriptionId: id, amountCents: 1 }))).not.toBe("OK");
    const cancelled = await makeSub(t, clientId, { status: "cancelled" });
    expect(await errorOf(admin.mutation(api.subscriptions.update, { subscriptionId: cancelled, amountCents: 1 }))).toMatchObject({ code: "BAD_STATE" });
  });

  it("la modifica finisce nel registro attivita'", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId);
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, nextRenewalAt: d(2026, 12, 20, 11) });
    const logs = await t.run((ctx) => ctx.db.query("auditLogs").take(20));
    expect(logs.some((l) => l.action === "subscription.updated" && l.resourceId === id)).toBe(true);
  });

  it("creando un abbonamento con rinnovo in un giorno diverso dall'inizio, i rinnovi seguono quel giorno", async () => {
    const { t, admin, clientId } = await setup();
    const id = await admin.mutation(api.subscriptions.create, { clientId, name: "Hosting", amountCents: 7900, interval: "month", startedAt: d(2026, 11, 3, 11), nextRenewalAt: d(2026, 11, 15, 11) });
    await t.mutation(internal.reminders.run, {});
    expect((await t.run((ctx) => ctx.db.get("subscriptions", id)))?.nextRenewalAt).toBe(d(2026, 12, 15));
  });
});

describe("pagamenti del rinnovo dopo una modifica", () => {
  async function invoice(t: ReturnType<typeof convexTest>, clientId: Id<"clients">, subscriptionId: Id<"subscriptions">, extra: Record<string, unknown>) {
    return t.run((ctx) =>
      ctx.db.insert("invoices", {
        clientId,
        subscriptionId,
        number: `ABB-${Math.random().toString(36).slice(2, 8)}`,
        issuedAt: d(2026, 12, 1),
        dueAt: d(2026, 12, 11),
        amountCents: 10700,
        currency: "EUR",
        status: "sent",
        visibleToClient: true,
        payNowEnabled: true,
        renewalFor: d(2026, 12, 11),
        ...extra,
      }),
    );
  }

  it("il pagamento «da pagare» del rinnovo segue nuova data e nuovo importo, senza crearne un secondo", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId, { nextRenewalAt: d(2026, 12, 11) });
    const open = await invoice(t, clientId, id, {});
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, nextRenewalAt: d(2026, 12, 20, 11), amountCents: 12000 });
    expect(await t.run((ctx) => ctx.db.get("invoices", open))).toMatchObject({ dueAt: d(2026, 12, 20, 11), renewalFor: d(2026, 12, 20, 11), amountCents: 12000, status: "sent", payNowEnabled: true });
    expect(await t.mutation(internal.reminders.generateRenewalInvoices, {})).toEqual({ created: 0 });
  });

  it("solo l'importo cambiato aggiorna il pagamento aperto del rinnovo in corso", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId, { nextRenewalAt: d(2026, 12, 11) });
    const open = await invoice(t, clientId, id, {});
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, amountCents: 9900 });
    expect(await t.run((ctx) => ctx.db.get("invoices", open))).toMatchObject({ dueAt: d(2026, 12, 11), amountCents: 9900 });
  });

  it("pagamenti scaduti, pagati, annullati o fatti a mano non vengono toccati", async () => {
    const { t, admin, clientId } = await setup();
    const id = await makeSub(t, clientId, { nextRenewalAt: d(2026, 12, 11) });
    const overdue = await invoice(t, clientId, id, { status: "overdue" });
    const paid = await invoice(t, clientId, id, { status: "paid", paidAt: d(2026, 12, 2) });
    const cancelled = await invoice(t, clientId, id, { status: "cancelled" });
    const manual = await invoice(t, clientId, id, { renewalFor: undefined });
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, nextRenewalAt: d(2026, 12, 20, 11), amountCents: 12000 });
    for (const inv of [overdue, paid, cancelled, manual]) {
      expect(await t.run((ctx) => ctx.db.get("invoices", inv))).toMatchObject({ dueAt: d(2026, 12, 11), amountCents: 10700 });
    }
  });

  it("quando il cliente paga, il rinnovo avanza nel nuovo giorno del mese", async () => {
    const { t, admin, clientId } = await setup(); // abbonamento iniziato l'11
    const id = await makeSub(t, clientId, { nextRenewalAt: d(2026, 12, 11) });
    const open = await invoice(t, clientId, id, {});
    await admin.mutation(api.subscriptions.update, { subscriptionId: id, nextRenewalAt: d(2026, 12, 20, 11) });
    await admin.mutation(api.invoices.setStatus, { invoiceId: open, status: "paid", paidAt: d(2026, 12, 9, 10) });
    expect((await t.run((ctx) => ctx.db.get("subscriptions", id)))?.nextRenewalAt).toBe(d(2027, 1, 20));
  });
});
