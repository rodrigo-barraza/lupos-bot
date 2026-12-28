// ============================================================
// AgentContext — the runtime context Prism assembles the prompt from
// ============================================================
// Prism's SystemPromptAssembler handles personality, tool policy,
// guidelines, and somatic state via AgentPersonaRegistry and
// SomaticStateService. Lupos only passes platform-specific runtime:
//   - platformContext: Discord server/channel/participant info, image captions
//   - Top-level: platform identifier, guild/channel IDs, participant IDs
// ============================================================

import type { Collection, Message } from "discord.js";

import config from "#root/config.ts";
import { APRIL_FOOLS_MODE, MessageConstant } from "#root/constants.ts";
import { isContextAsk } from "#root/services/discord/ContextAsk.ts";
import {
  imageRulesContext,
  type ImageRulesRecord,
} from "#root/services/discord/ImageRules.ts";
import { presenceVisible } from "#root/services/discord/PresenceVisibility.ts";
import type { TurnCast } from "#root/services/looks/TurnCast.ts";

/** Something about the server he is told when the conversation calls for it. */
export interface ServerLore {
  title?: string;
  keywords?: string | string[];
  description?: string;
}

/** The lore whose keywords the recent messages, or their authors, match. */
export function serverLoreFor(
  message: Message,
  recentMessages: Collection<string, Message>,
): ServerLore[] {
  if (
    message.guildId !== config.GUILD_ID_PRIMARY &&
    message.guildId !== config.GUILD_ID_TESTING
  ) {
    return [];
  }
  // Match recent messages and user names against custom context keywords
  const customContextWhitemane = MessageConstant.customContextWhitemane;
  const serverContextSet = new Set<ServerLore>();

  const contextWithPatterns = customContextWhitemane.map(
    (context: { keywords: string | string[] }) => {
      const keywords = Array.isArray(context.keywords)
        ? context.keywords
        : context.keywords.split(/[,\s]+/);
      const patterns = keywords.map(
        (keyword: string) =>
          new RegExp(
            `\\b${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
            "i",
          ),
      );
      return { context, patterns };
    },
  );

  // Search recent messages for custom context keyword matches
  for (const recentMessage of recentMessages.values()) {
    let searchText = `${recentMessage.cleanContent}`;

    if (recentMessage.author) {
      searchText += ` ${recentMessage.author?.globalName} ${recentMessage.author?.username} ${recentMessage.author?.displayName}`;
    }

    searchText = searchText.toLowerCase();

    for (const { context, patterns } of contextWithPatterns) {
      if (patterns.some((pattern: RegExp) => pattern.test(searchText))) {
        serverContextSet.add(context);
      }
    }
  }
  return [...serverContextSet];
}

interface AgentContextParts {
  message: Message;
  /** Somebody asked him, rather than him chiming in. */
  isAddressed: boolean;
  /** Who a drawing shows; null when none is asked for. */
  cast: TurnCast | null;
  /** The description of the place and the people (PromptSections). */
  systemPrompt: string;
  serverContext: ServerLore[];
  imageContext: string | null;
  participantUserIds: string[];
  imageRuleRecords: ImageRulesRecord[];
  /** The message's words, in lower case. */
  messageText: string;
}

/** The Discord-specific runtime data. */
function platformContextOf({
  message,
  systemPrompt,
  serverContext,
  imageContext,
  cast,
}: AgentContextParts): Record<string, unknown> {
  const messageGuildId = message.guildId || null;
  const messageChannelId = message.channelId || null;
  const platformContext: Record<string, unknown> = {};
  if (systemPrompt) {
    platformContext.description = systemPrompt;
  }
  if (serverContext?.length) {
    let serverContextText = "\n\n# Relevant information for this conversation";
    for (const contextItem of serverContext) {
      serverContextText += `\n\n# ${contextItem.title}`;
      serverContextText += `\n- Keywords: ${contextItem.keywords}`;
      serverContextText += `\n- Description: ${contextItem.description}`;
    }
    platformContext.serverContext = serverContextText;
  }
  const pictures = [imageContext, cast?.castContext].filter(Boolean);
  if (pictures.length) {
    platformContext.imageContext = `\n${pictures.join("\n\n")}`;
  }
  if (messageGuildId) {
    let idsBlock = `# Discord IDs\n- Guild ID: ${messageGuildId}`;
    if (messageChannelId) idsBlock += `\n- Channel ID: ${messageChannelId}`;
    const presenceFields = presenceVisible(message.client)
      ? "presence, activities, "
      : "";
    idsBlock += `\n- Participant context above is intentionally slim. For anyone's full profile (${presenceFields}roles, permissions, join/boost dates, voice state, timeout status) call get_discord_user_profile with this Guild ID and their numeric user ID (the digits inside their <@...> tag).`;
    platformContext.ids = idsBlock;
  }
  return platformContext;
}

/** Every clock of the Clock Crew, or null when they can't be read. */
async function listOfClocks(): Promise<string | null> {
  try {
    const { ClockCrewConstants } = await import("#root/constants.ts");
    const clockWithoutProfiles = ClockCrewConstants.clocks_without_profiles;
    const clocksWithProfiles = ClockCrewConstants.clocks_with_profiles;
    const allClocks = [...clockWithoutProfiles, ...clocksWithProfiles];

    if (allClocks.length) {
      let clockCtx = `\n# List of Clocks`;
      for (const clock of allClocks) {
        clockCtx += `\n- ${clock.name}`;
        if (clock.description) {
          clockCtx += `\n  - Description: ${clock.description}`;
        }
      }
      return clockCtx;
    }
  } catch (clockErr: unknown) {
    console.warn(
      `⏰ [DiscordService] Clock Crew context failed: ${(clockErr as Error).message}`,
    );
  }
  return null;
}

export async function buildAgentContext(
  parts: AgentContextParts,
): Promise<Record<string, unknown>> {
  const { message, participantUserIds, imageRuleRecords, messageText, cast } =
    parts;
  const agentContext: Record<string, unknown> = {
    platform: "discord",
    guildId: message.guildId || null,
    channelId: message.channelId || null,
    // Who Lupos is answering — Prism forwards it to tools-service as
    // x-discord-user-id, which scopes what his tools may reach for
    // this person (contract §1/§2).
    requesterUserId: message.author.id,
    participantUserIds:
      participantUserIds.length > 0 ? participantUserIds : null,
    aprilFoolsMode: APRIL_FOOLS_MODE,
    platformContext: platformContextOf(parts),
  };
  // The message a look may be changed by: one somebody posted to him. A
  // right-click ask was never posted, so it can change none.
  if (parts.isAddressed && !isContextAsk(message)) {
    agentContext.sourceMessageId = message.id;
  }
  if (cast?.castUserIds.length) agentContext.castUserIds = cast.castUserIds;
  if (cast?.drawnUserIds.length) agentContext.drawnUserIds = cast.drawnUserIds;
  const turnImageRules = imageRulesContext(imageRuleRecords, messageText);
  if (turnImageRules) agentContext.imageRules = turnImageRules;

  // Clock Crew context — if this is the Clock Crew guild, build the
  // clocks list for injection into the persona. The persona identity
  // is handled by AgentPersonaRegistry based on guildId.
  if (message.guildId === config.GUILD_ID_CLOCK_CREW) {
    const clockCrewContext = await listOfClocks();
    if (clockCrewContext) agentContext.clockCrewContext = clockCrewContext;
  }
  return agentContext;
}
