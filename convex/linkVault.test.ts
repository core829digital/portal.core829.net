/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { openToken, sealToken, vaultEnabled } from "./lib/linkVault";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const KEY = "una-chiave-lunga-e-casuale-per-i-test";

const asUser = (t: ReturnType<typeof convexTest>, userId: Id<"users">) =>
  t.withIdentity({ subject: `${userId}|s1`, issuer: "https://test.local", tokenIdentifier: `https://test.local|${userId}|s1` });

async function setup() {
  const t = convexTest(schema, modules);
  await t.run((ctx) => ctx.db.insert("admins", { email: "stefan@core829.net", addedAt: Date.now() }));
  const admin = asUser(t, await t.run((ctx) => ctx.db.insert("users", { email: "stefan@core829.net", emailVerificationTime: Date.now() })));
  const stranger = asUser(t, await t.run((ctx) => ctx.db.insert("users", { email: "altro@esempio.it", emailVerificationTime: Date.now() })));
  const clientId = await t.run((ctx) => ctx.db.insert("clients", { displayName: "Dimitri", contactName: "Dimitri", email: "d@e.it", packageType: "standard", status: "active" }));
  return { t, admin, stranger, clientId };
}
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "OK";
  } catch (e) {
    const data = (e as { data?: unknown }).data;
    return typeof data === "object" && data && "code" in data ? String((data as { code: unknown }).code) : String(e);
  }
};

beforeEach(() => {
  process.env.ADMIN_EMAILS = "stefan@core829.net";
});
afterEach(() => {
  delete process.env.LINK_VAULT_KEY;
  delete process.env.ADMIN_EMAILS;
});

describe("cassaforte dei link", () => {
  it("cifra e decifra; con un'altra chiave o con dati alterati non restituisce nulla", async () => {
    const sealed = await sealToken(KEY, "tokenSegreto");
    expect(sealed).not.toContain("tokenSegreto");
    expect(await openToken(KEY, sealed)).toBe("tokenSegreto");
    expect(await openToken("un-altra-chiave-molto-lunga", sealed)).toBeNull();
    expect(await openToken(KEY, sealed.slice(0, -4) + "AAAA")).toBeNull();
    expect(vaultEnabled("corta")).toBe(false);
    expect(vaultEnabled(undefined)).toBe(false);
  });

  it("con la chiave: l'amministratore rivede il link, la visualizzazione e' registrata, nel database non c'e' il token in chiaro", async () => {
    process.env.LINK_VAULT_KEY = KEY;
    const h = await setup();
    const { linkId, token } = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientId });
    const row = await h.t.run((ctx) => ctx.db.get("accessLinks", linkId));
    expect(row?.tokenCipher).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(token);
    const [listed] = await h.admin.query(api.accessLinks.listByClient, { clientId: h.clientId });
    expect(listed.canReveal).toBe(true);
    expect(await h.admin.action(api.accessLinks.reveal, { linkId })).toEqual({ token });
    const logs = await h.t.run((ctx) => ctx.db.query("auditLogs").collect());
    expect(logs.some((l) => l.action === "access_link.revealed")).toBe(true);
  });

  it("solo l'amministratore; link revocato o senza chiave non si mostrano", async () => {
    process.env.LINK_VAULT_KEY = KEY;
    const h = await setup();
    const { linkId } = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientId });
    expect(await code(h.stranger.action(api.accessLinks.reveal, { linkId }))).toBe("FORBIDDEN");
    expect(await code(h.t.action(api.accessLinks.reveal, { linkId }))).not.toBe("OK");
    await h.admin.mutation(api.accessLinks.revoke, { linkId });
    expect(await code(h.admin.action(api.accessLinks.reveal, { linkId }))).toBe("NOT_FOUND");
    expect((await h.admin.query(api.accessLinks.listByClient, { clientId: h.clientId }))[0].canReveal).toBe(false);
  });

  it("senza chiave: il link si crea come prima ma non si salva nulla e non si puo' rivedere", async () => {
    const h = await setup();
    const { linkId } = await h.admin.mutation(api.accessLinks.create, { clientId: h.clientId });
    expect((await h.t.run((ctx) => ctx.db.get("accessLinks", linkId)))?.tokenCipher).toBeUndefined();
    expect((await h.admin.query(api.accessLinks.listByClient, { clientId: h.clientId }))[0].canReveal).toBe(false);
    expect(await code(h.admin.action(api.accessLinks.reveal, { linkId }))).toBe("BAD_STATE");
  });
});
