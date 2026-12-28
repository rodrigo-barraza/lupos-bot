// ============================================================
// LookReaders — who may see how the members are pictured
// ============================================================
// A look is shown to whoever can read the conversation it is asked for in.
// Seeing one needs no message of theirs, as changing one does: a
// right-click ask was never posted.
// ============================================================

import type { Client } from "discord.js";

import {
  type ActionBody,
  type ActionContext,
  ActionError,
  resolveActionContext,
} from "#root/services/discord/AgentActionGuards.ts";
import { isReader } from "#root/services/discord/ChannelVisibility.ts";

export async function resolveLookReader(
  client: Client,
  body: ActionBody,
): Promise<ActionContext> {
  const context = await resolveActionContext(client, body);
  if (!(await isReader(context.channel, context.requester))) {
    throw new ActionError(403, "They can't read the channel this is asked in.");
  }
  return context;
}
