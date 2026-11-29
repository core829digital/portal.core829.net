/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signWebhook, verifyWebhook } from "./lib/webhookSignature";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const BRIDGE = "whsec_" + btoa("0123456789abcdef0123456789abcdef");
const CRM = "whsec_" + btoa("crm-crm-crm-crm-crm-crm-crm-crm-1");

async function contact(t: ReturnType<typeof convexTest>, extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({ name: "Anna Verdi", email: "anna@azienda.it", company: "Azienda Srl", service: "E-commerce", message: "[Richiesta da ecommerce.core829.net · Servizio: E-commerce]\n\nVorrei un negozio online", locale: "it", ...extra });
  const headers = await signWebhook({ secret: BRIDGE, id: `evt_${Math.random().toString(36).slice(2)}`, body, nowMs: Date.now() });
  return t.fetch("/site/contact", { method: "POST", headers, body });
}

type Call = { url: string; headers: Headers; body: string };
let calls: Call[] = [];

beforeEach(() => {
  calls = [];
  process.env.SITE_BRIDGE_SECRET = BRIDGE;
  process.env.ADMIN_EMAILS = "stefan@core829.net";
  process.env.SITE_URL = "https://portal.core829.net";
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: String(init.body) });
    return new Response("{}", { status: 200 });
  });
});
afterEach(() => {
  for (const k of ["SITE_BRIDGE_SECRET", "ADMIN_EMAILS", "SITE_URL", "CRM_LEADS_URL", "CRM_LEADS_SECRET", "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID"]) delete process.env[k];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("richieste dei siti verso CRM e telefono", () => {
  it("inoltra al CRM firmato, avvisa su Telegram senza il testo e mette «Rispondi» al visitatore", async () => {
    process.env.CRM_LEADS_URL = "https://crm.test/integrations/site/leads";
    process.env.CRM_LEADS_SECRET = CRM;
    process.env.TELEGRAM_BOT_TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abc";
    process.env.TELEGRAM_CHAT_ID = "987654321";
    const t = convexTest(schema, modules);
    expect((await contact(t)).status).toBe(200);
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const crm = calls.find((c) => c.url.startsWith("https://crm.test"));
    expect(crm).toBeDefined();
    expect((await verifyWebhook({ secret: CRM, headers: crm!.headers, body: crm!.body, nowMs: Date.now() })).ok).toBe(true);
    expect(JSON.parse(crm!.body)).toMatchObject({ email: "anna@azienda.it", service: "E-commerce", origin: "ecommerce.core829.net", locale: "it" });

    const tg = calls.find((c) => c.url.startsWith("https://api.telegram.org/"));
    expect(tg).toBeDefined();
    const text = JSON.parse(tg!.body).text as string;
    expect(text).toContain("Nuova richiesta · E-commerce: Anna Verdi");
    expect(text).toContain("https://portal.core829.net/admin/site");
    expect(text).not.toContain("negozio online");

    const notes = await t.run((ctx) => ctx.db.query("notifications").collect());
    const admin = notes.find((n) => n.kind === "site_message");
    expect(admin).toMatchObject({ replyTo: "anna@azienda.it", subject: "Nuova richiesta · E-commerce: Anna Verdi" });
  });

  it("senza configurazione non chiama né il CRM né Telegram", async () => {
    const t = convexTest(schema, modules);
    expect((await contact(t)).status).toBe(200);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls.filter((c) => c.url.startsWith("https://crm.test") || c.url.includes("telegram"))).toHaveLength(0);
  });

  it("se il CRM non risponde ritenta, al massimo 3 volte", async () => {
    process.env.CRM_LEADS_URL = "https://crm.test/integrations/site/leads";
    process.env.CRM_LEADS_SECRET = CRM;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), headers: new Headers(init.headers), body: String(init.body) });
      return new Response("{}", { status: String(url).startsWith("https://crm.test") ? 503 : 200 });
    });
    const t = convexTest(schema, modules);
    await contact(t);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(calls.filter((c) => c.url.startsWith("https://crm.test"))).toHaveLength(4);
  });
});
