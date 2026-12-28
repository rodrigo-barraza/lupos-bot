// ============================================================
// Looks — how Lupos pictures the members
// ============================================================
// Consumed by tools-service: change_discord_look, manage_discord_look and
// generate_image. All three are POST and refuse to run without the shared
// secret, the reading ones too: what they return is about people.
//
// Returns: 200 { ok: true, ... } | 4xx/5xx { ok: false, error }
// ============================================================

import type { Client } from "discord.js";
import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";

import config from "#root/config.ts";
import { actionBody, sendAction } from "#root/routes/guild/ActionRoutes.ts";
import {
  type ActionBody,
  ActionError,
  runAgentAction,
} from "#root/services/discord/AgentActionGuards.ts";
import { resolveCast } from "#root/services/looks/LookCast.ts";
import { changeLook, manageLook } from "#root/services/looks/LookChanges.ts";
import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";

/**
 * apiAuth lets everything through when no secret is configured, so these
 * routes ask for one themselves.
 */
const guarded = (
  label: string,
  action: (
    client: Client,
    body: ActionBody,
  ) => Promise<Record<string, unknown>>,
) =>
  asyncHandler(async (req: Request, res: Response) => {
    sendAction(
      res,
      await runAgentAction(label, async () => {
        if (!config.API_SHARED_SECRET) {
          throw new ActionError(503, "Looks need API_SHARED_SECRET to be set.");
        }
        return action(DiscordWrapper.getClient("lupos"), actionBody(req));
      }),
    );
  });

// ─── POST /guild/look/change ────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId,
//         sourceMessageId, userId, part, look, effect? }
// → { ok, member, part, look, note }
export const postLookChange = guarded("guild/look/change", changeLook);

// ─── POST /guild/look/manage ────────────────────────────────────
// Body: { …the conversation, sourceMessageId, userId, action, trait? }
// → { ok, member, done, note } | for "view": { ok, member, look: [...] }
export const postLookManagement = guarded("guild/look/manage", manageLook);

// ─── POST /guild/look/cast ──────────────────────────────────────
// Body: { …the conversation, userIds[], inWords? }
// → { ok, cast: [{ userId, name, look, bodyReplaced, picture, appearance? }] }
export const postLookCast = guarded("guild/look/cast", resolveCast);
