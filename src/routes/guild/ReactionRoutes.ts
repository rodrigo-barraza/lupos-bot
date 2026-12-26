// ============================================================
// ReactionRoutes — Lupos reacts to a message
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";
import type { TextChannel, MessageReaction } from "discord.js";
import type { MongoClient } from "mongodb";

import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";
import config from "#root/config.ts";
import DiscordUtilityService from "#root/services/DiscordUtilityService.ts";
import { reactorsOf } from "#root/services/discord/HighlightCard.ts";
import {
  ActionError,
  CooldownWindow,
} from "#root/services/discord/AgentActionGuards.ts";
import { checkReactScope } from "#root/services/DiscordActionService.ts";

// ─── POST /guild/react ──────────────────────────────────────────
// Adds an emoji reaction to a message via the Lupos bot account.
// Body: { guildId?, channelId, messageId, emoji, requesterUserId?, scopeGuildId? }
// emoji is either the Unicode character itself or "name:id" for custom.
// scopeGuildId (the conversation's guild, from tools-service) confines
// the target channel to that guild; requesterUserId must be able to see
// the channel.
//
// Returns:
//   200 { success: true }
//   403 { ok: false, error }   (outside the conversation's guild / hidden channel)
//   409 { alreadyReacted: true }
//   429 { error: "Rate limited" }

/** One reaction each two seconds in a guild, by its id. */
const reactCooldown = new CooldownWindow(2000);

export const react = asyncHandler(async (req: Request, res: Response) => {
  try {
    const { channelId, messageId, emoji } = req.body ?? {};

    if (!channelId || !messageId || !emoji) {
      return res
        .status(400)
        .json({ error: "channelId, messageId, and emoji are required" });
    }

    // ── Scope: checked before the cooldown, so a refusal spends none ─
    let guildId: string;
    try {
      guildId =
        (await checkReactScope(
          DiscordWrapper.getClient("lupos"),
          req.body,
          config.GUILD_ID_CLOCK_CREW,
        )) ?? "";
    } catch (scopeError: unknown) {
      if (scopeError instanceof ActionError) {
        return res
          .status(scopeError.status)
          .json({ ok: false, error: scopeError.message });
      }
      throw scopeError;
    }

    // The claim stands even when the reaction fails: each try asks Discord.
    const now = Date.now();
    if (reactCooldown.tryClaim(guildId, now) === null) {
      return res.status(429).json({
        error: "Rate limited",
        retryAfterMs: reactCooldown.remainingMs(guildId, now),
      });
    }

    const client = DiscordWrapper.getClient("lupos");
    const guild = client.guilds.cache.get(guildId);
    if (!guild) {
      return res.status(404).json({ error: "Guild not found" });
    }

    const channel = guild.channels.cache.get(channelId) as
      | TextChannel
      | undefined;
    if (!channel) {
      return res.status(404).json({ error: "Channel not found" });
    }

    // Fetch the message
    let message;
    try {
      message = await channel.messages.fetch(messageId);
    } catch {
      return res.status(404).json({ error: "Message not found" });
    }

    // ── Resolve the emoji identifier ────────────────────────────
    // Custom emoji comes as "name:id" → we need to check if the
    // bot already reacted with it, then call message.react().
    const isCustom = /^\w+:\d+$/.test(emoji);
    const reactionIdentifier = isCustom ? emoji : emoji;

    // ── Check if bot already reacted with this emoji ────────────
    const botId = client.user!.id;
    const existingReaction = message.reactions.cache.find(
      (r: MessageReaction) => {
        if (isCustom) {
          return r.emoji.id === emoji.split(":")[1];
        }
        return r.emoji.name === emoji && !r.emoji.id;
      },
    );
    const reactors = existingReaction ? await reactorsOf(existingReaction) : [];
    if (reactors.some((user) => user.id === botId)) {
      return res.status(409).json({ alreadyReacted: true });
    }

    // ── React ───────────────────────────────────────────────────
    await message.react(reactionIdentifier);

    // discord.js has added it to `message`; the archive's copy follows,
    // for the SSE stream that reads it.
    const { default: MongoService } =
      await import("#root/services/MongoService.ts");
    await DiscordUtilityService.syncReactionsToMongo(
      message,
      MongoService.getClient("local") as MongoClient,
    );

    res.json({ success: true });
  } catch (error: unknown) {
    console.error(
      "[guild/react] Error:",
      (error as Error).message,
      (error as Error).stack,
    );
    res
      .status(500)
      .json({ error: "Failed to react", detail: (error as Error).message });
  }
});
