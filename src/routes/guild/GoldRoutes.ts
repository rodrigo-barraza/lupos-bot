// ============================================================
// Gold — Lupos agent economy endpoints
// ============================================================
// Consumed by tools-service's Discord tools (get_discord_gold_balance,
// give_discord_gold, mug_discord_gold). All caps and clamps are
// enforced in luposAgentGold — these routes are thin adapters.
// give/mug take the conversation's requesterUserId (≤5 gold actions per
// requester per UTC day per guild → 429) and scopeGuildId (a different
// guildId → 403).
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";

import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";
import {
  luposGetGoldBalance,
  luposGiveGold,
  luposMugGold,
} from "#root/commands/utility/gold/luposAgentGold.ts";
import {
  SCOPE_ERROR,
  isSnowflake,
} from "#root/services/discord/AgentActionGuards.ts";
import type {
  ActionBody,
  ActionResponse,
} from "#root/services/discord/AgentActionGuards.ts";
import { actionBody, sendAction } from "#root/routes/guild/ActionRoutes.ts";

/**
 * The give/mug preconditions beyond the required fields: guildId inside
 * the conversation's guild, and a well-formed requester id.
 */
function goldRequestRefusal(body: ActionBody): ActionResponse | null {
  if (body.scopeGuildId && body.scopeGuildId !== body.guildId) {
    return { status: 403, body: { ok: false, error: SCOPE_ERROR } };
  }
  if (body.requesterUserId && !isSnowflake(body.requesterUserId)) {
    return {
      status: 400,
      body: { ok: false, error: "requesterUserId must be a Discord id" },
    };
  }
  return null;
}

/** A spent requester allowance is a 429; every other result is a 200. */
function sendGoldResult(
  res: Response,
  result: { ok: boolean; reason?: string; summary?: string },
) {
  if (!result.ok && result.reason === "requester_cap") {
    return res.status(429).json({ ok: false, error: result.summary });
  }
  return res.json(result);
}

// ─── GET /gold/balance ──────────────────────────────────────────
// Query: ?guildId=...&userId=...
export const goldBalance = asyncHandler(async (req: Request, res: Response) => {
  const guildId = req.query.guildId as string;
  const userId = req.query.userId as string;
  if (!guildId || !userId) {
    return res.status(400).json({ error: "guildId and userId are required" });
  }
  const client = DiscordWrapper.getClient("lupos");
  res.json(await luposGetGoldBalance(client, guildId, userId));
});

// ─── POST /gold/give ────────────────────────────────────────────
// Body: { guildId, targetUserId, amount?, note?, requesterUserId?, scopeGuildId? }
export const giveGold = asyncHandler(async (req: Request, res: Response) => {
  const body = actionBody(req);
  const { guildId, targetUserId, amount, note, requesterUserId } =
    req.body || {};
  if (!guildId || !targetUserId) {
    return res
      .status(400)
      .json({ error: "guildId and targetUserId are required" });
  }
  const refusal = goldRequestRefusal(body);
  if (refusal) return sendAction(res, refusal);
  const client = DiscordWrapper.getClient("lupos");
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return res.status(404).json({ error: "Guild not found" });
  sendGoldResult(
    res,
    await luposGiveGold(
      client,
      guild,
      targetUserId,
      Number(amount) || 0,
      note,
      requesterUserId || undefined,
    ),
  );
});

// ─── POST /gold/mug ─────────────────────────────────────────────
// Body: { guildId, channelId?, targetUserId, amount?, note?, requesterUserId?, scopeGuildId? }
export const mugGold = asyncHandler(async (req: Request, res: Response) => {
  const body = actionBody(req);
  const { guildId, channelId, targetUserId, amount, note, requesterUserId } =
    req.body || {};
  if (!guildId || !targetUserId) {
    return res
      .status(400)
      .json({ error: "guildId and targetUserId are required" });
  }
  const refusal = goldRequestRefusal(body);
  if (refusal) return sendAction(res, refusal);
  const client = DiscordWrapper.getClient("lupos");
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  if (!guild) return res.status(404).json({ error: "Guild not found" });
  sendGoldResult(
    res,
    await luposMugGold(
      client,
      guild,
      channelId,
      targetUserId,
      Number(amount) || 0,
      note,
      requesterUserId || undefined,
    ),
  );
});
