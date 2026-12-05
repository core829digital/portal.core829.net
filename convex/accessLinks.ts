import { v } from "convex/values";
import { action, env, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { audit } from "./lib/audit";
import { requireAdmin } from "./lib/auth";
import { randomToken } from "./lib/crypto";
import { fail } from "./lib/errors";
import { hashLinkToken } from "./lib/links";
import { openToken, sealToken, vaultEnabled } from "./lib/linkVault";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { assertIntInRange, cleanText } from "./lib/text";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIVE_LINKS_PER_CLIENT = 5;

/**
 * Crea il link personale del cliente. Il token in chiaro viene restituito UNA SOLA VOLTA,
 * qui: nel database resta solo il suo hash, quindi non e' piu' recuperabile. Per un nuovo link
 * se ne crea un altro e si revoca il vecchio.
 */
export const create = mutation({
  args: { clientId: v.id("clients"), label: v.optional(v.string()), ttlDays: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { actorId } = await requireAdmin(ctx);
    const client = await ctx.db.get("clients", args.clientId);
    if (!client) return fail("NOT_FOUND", "Cliente non trovato.");

    const ttlDays = assertIntInRange(args.ttlDays ?? 90, 1, 365, "durata");
    const activeLinks = await ctx.db
      .query("accessLinks")
      .withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
      .order("desc")
      .take(50);
    if (activeLinks.filter((l) => l.active).length >= MAX_ACTIVE_LINKS_PER_CLIENT) {
      return fail("CONFLICT", "Troppi link attivi per questo cliente: revocane uno prima.");
    }

    const token = randomToken();
    const now = Date.now();
    const expiresAt = now + ttlDays * DAY_MS;
    const linkId = await ctx.db.insert("accessLinks", {
      clientId: args.clientId,
      tokenHash: await hashLinkToken(token),
      active: true,
      prefix: token.slice(0, 4),
      label: args.label === undefined ? undefined : cleanText(args.label, { field: "etichetta", max: 60 }),
      expiresAt,
      useCount: 0,
      tokenCipher: vaultEnabled(env.LINK_VAULT_KEY) ? await sealToken(env.LINK_VAULT_KEY, token) : undefined,
    });
    await audit(ctx, {
      actorType: "admin",
      actorId,
      clientId: args.clientId,
      action: "access_link.created",
      resourceType: "accessLink",
      resourceId: linkId,
      metadata: { ttlDays },
    });
    return { linkId, token, expiresAt };
  },
});

export const revoke = mutation({
  args: { linkId: v.id("accessLinks") },
  handler: async (ctx, args) => {
    const { actorId } = await requireAdmin(ctx);
    const link = await ctx.db.get("accessLinks", args.linkId);
    if (!link) return fail("NOT_FOUND", "Link non trovato.");
    if (!link.active) return null;

    await ctx.db.patch("accessLinks", args.linkId, { active: false, revokedAt: Date.now() });
    // Chiude subito anche le sessioni di sblocco gia' aperte da questo link.
    const sessions = await ctx.db
      .query("unlockSessions")
      .withIndex("by_linkId", (q) => q.eq("linkId", args.linkId))
      .take(100);
    for (const session of sessions) await ctx.db.delete("unlockSessions", session._id);

    await audit(ctx, {
      actorType: "admin",
      actorId,
      clientId: link.clientId,
      action: "access_link.revoked",
      resourceType: "accessLink",
      resourceId: args.linkId,
    });
    return null;
  },
});

/** Elenco dei link di un cliente. Non contiene mai il token ne' il suo hash. */
export const listByClient = query({
  args: { clientId: v.id("clients") },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    const links = await ctx.db
      .query("accessLinks")
      .withIndex("by_clientId", (q) => q.eq("clientId", args.clientId))
      .order("desc")
      .take(50);
    return links.map((l) => ({
      linkId: l._id,
      label: l.label ?? null,
      prefix: l.prefix,
      active: l.active,
      expiresAt: l.expiresAt,
      revokedAt: l.revokedAt ?? null,
      lastUsedAt: l.lastUsedAt ?? null,
      useCount: l.useCount,
      /** L'amministratore puo' rivedere il link (solo se attivo e salvato nella cassaforte). */
      canReveal: l.active && l.tokenCipher !== undefined,
    }));
  },
});

/** Solo per l'azione `reveal`: il testo cifrato di un link ATTIVO (l'accesso admin e' verificato prima, dall'azione). */
export const cipherForReveal = internalQuery({
  args: { linkId: v.id("accessLinks") },
  handler: async (ctx, args): Promise<{ clientId: Id<"clients">; sealed: string } | null> => {
    const link = await ctx.db.get("accessLinks", args.linkId);
    if (!link || !link.active || !link.tokenCipher) return null;
    return { clientId: link.clientId, sealed: link.tokenCipher };
  },
});

export const logReveal = internalMutation({
  args: { linkId: v.id("accessLinks"), clientId: v.id("clients"), actorId: v.string() },
  handler: async (ctx, args): Promise<null> => {
    await audit(ctx, { actorType: "admin", actorId: args.actorId, clientId: args.clientId, action: "access_link.revealed", resourceType: "accessLink", resourceId: args.linkId });
    return null;
  },
});

/**
 * Amministratore: rivede il link di un cliente (quelli creati con la cassaforte attiva). Ogni visualizzazione e' registrata.
 * Restituisce il token; l'indirizzo completo lo compone il browser.
 */
export const reveal = action({
  args: { linkId: v.id("accessLinks") },
  handler: async (ctx, args): Promise<{ token: string }> => {
    const { actorId } = await ctx.runQuery(internal.docStudio.assertAdmin, {}); // prima di tutto: solo l'amministratore
    if (!vaultEnabled(env.LINK_VAULT_KEY)) return fail("BAD_STATE", "La visualizzazione dei link non è attiva: manca la chiave di sicurezza.");
    const row = await ctx.runQuery(internal.accessLinks.cipherForReveal, { linkId: args.linkId });
    if (!row) return fail("NOT_FOUND", "Questo link non si può rivedere (è scaduto, revocato o creato prima dell'attivazione). Creane uno nuovo.");
    const token = await openToken(env.LINK_VAULT_KEY, row.sealed);
    if (!token) return fail("BAD_STATE", "Non riesco a leggere questo link. Creane uno nuovo.");
    await ctx.runMutation(internal.accessLinks.logReveal, { linkId: args.linkId, clientId: row.clientId, actorId });
    return { token };
  },
});
