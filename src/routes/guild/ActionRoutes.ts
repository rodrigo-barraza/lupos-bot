// ============================================================
// Agent actions — polls, threads, reminders, nickname, his pin
// ============================================================
// Consumed by tools-service's Discord action tools
// (create_discord_poll, create_discord_thread,
// schedule/list/cancel_discord_reminder, set_discord_nickname,
// pin_discord_message, unpin_discord_message). Bodies
// carry the conversation's trusted context — guildId, channelId,
// requesterUserId, scopeGuildId — never the model's choice of place.
// Every check lives in DiscordActionService / RemindersService /
// LuposPinService / AgentActionGuards; these routes are thin adapters.
//
// Returns: 200 { ok: true, ... } | 4xx/5xx { ok: false, error }
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";

import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";
import { runAgentAction } from "#root/services/discord/AgentActionGuards.ts";
import type {
  ActionBody,
  ActionResponse,
} from "#root/services/discord/AgentActionGuards.ts";
import {
  createPoll,
  createThread,
  setOwnNickname,
} from "#root/services/DiscordActionService.ts";
import { pinMessage, unpinMessage } from "#root/services/LuposPinService.ts";
import RemindersService from "#root/services/RemindersService.ts";

export function sendAction(res: Response, { status, body }: ActionResponse) {
  res.status(status).json(body);
}

export function actionBody(req: Request): ActionBody {
  return (req.body ?? {}) as ActionBody;
}

// ─── POST /guild/poll ───────────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId,
//         question, answers[], durationHours?, allowMultiselect? }
// → { ok, messageId, url }
export const postPoll = asyncHandler(async (req: Request, res: Response) => {
  const client = DiscordWrapper.getClient("lupos");
  sendAction(
    res,
    await runAgentAction("guild/poll", () =>
      createPoll(client, actionBody(req)),
    ),
  );
});

// ─── POST /guild/thread ─────────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId,
//         name, messageId?, autoArchiveMinutes? }
// → { ok, threadId, url }
export const openThread = asyncHandler(async (req: Request, res: Response) => {
  const client = DiscordWrapper.getClient("lupos");
  sendAction(
    res,
    await runAgentAction("guild/thread", () =>
      createThread(client, actionBody(req)),
    ),
  );
});

// ─── POST /guild/reminders ──────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId,
//         text, delayMinutes? | dueAt?, pingUserId? }
// → { ok, reminder: { id, dueAt, text, channelId, pingUserId, setByUserId } }
export const addReminder = asyncHandler(async (req: Request, res: Response) => {
  const client = DiscordWrapper.getClient("lupos");
  sendAction(
    res,
    await runAgentAction("guild/reminders", () =>
      RemindersService.createReminder(client, actionBody(req)),
    ),
  );
});

// ─── GET /guild/reminders ───────────────────────────────────────
// Query: ?guildId=...&requesterUserId=...
// → { ok, reminders: [{ id, dueAt, text, channelId, pingUserId, setByUserId }] }
//   (pending ones the requester set or that ping them, soonest first)
export const listReminders = asyncHandler(
  async (req: Request, res: Response) => {
    sendAction(
      res,
      await runAgentAction("guild/reminders:list", () =>
        RemindersService.listReminders(req.query as ActionBody),
      ),
    );
  },
);

// ─── POST /guild/reminders/cancel ───────────────────────────────
// Body: { guildId, requesterUserId, scopeGuildId, reminderId }
// → { ok, reminder: { id, dueAt, text, channelId, pingUserId, setByUserId, status } }
export const cancelReminder = asyncHandler(
  async (req: Request, res: Response) => {
    sendAction(
      res,
      await runAgentAction("guild/reminders:cancel", () =>
        RemindersService.cancelReminder(actionBody(req)),
      ),
    );
  },
);

// ─── POST /guild/nickname ───────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId, nickname }
// ("" resets) → { ok, nickname }
export const changeNickname = asyncHandler(
  async (req: Request, res: Response) => {
    const client = DiscordWrapper.getClient("lupos");
    sendAction(
      res,
      await runAgentAction("guild/nickname", () =>
        setOwnNickname(client, actionBody(req)),
      ),
    );
  },
);

// ─── POST /guild/pin ────────────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId, messageId }
// → { ok, messageId, url, replacedPrevious, unchanged? }
export const pin = asyncHandler(async (req: Request, res: Response) => {
  const client = DiscordWrapper.getClient("lupos");
  sendAction(
    res,
    await runAgentAction("guild/pin", () =>
      pinMessage(client, actionBody(req)),
    ),
  );
});

// ─── POST /guild/unpin ──────────────────────────────────────────
// Body: { guildId, channelId, requesterUserId, scopeGuildId }
// → { ok, unpinned }
export const unpin = asyncHandler(async (req: Request, res: Response) => {
  const client = DiscordWrapper.getClient("lupos");
  sendAction(
    res,
    await runAgentAction("guild/unpin", () =>
      unpinMessage(client, actionBody(req)),
    ),
  );
});
