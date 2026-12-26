// ============================================================
// RandomTagRequest — what Lupos is asked to write, and from what
// ============================================================

import PrismService from "#root/services/PrismService.ts";
import { MessageConstant } from "#root/constants.ts";
import utilities from "#root/utilities.ts";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";
import type { Collection, GuildMember, Message } from "discord.js";

const { consoleLog } = utilities;

export interface SelectedMember {
  member: GuildMember;
  displayName: string;
  username: string;
  id: string;
}

interface CustomContext {
  title: string;
  keywords: string;
  description: string;
}

/** The last 15 messages as "name: words", oldest first; "" when silent. */
export function describeChat(
  recentMessages: Collection<string, Message> | null,
): string {
  let conversationContext = "";
  if (recentMessages && recentMessages.size > 0) {
    const messagesArray: Message[] = Array.from(
      recentMessages.values(),
    ).reverse() as Message[];
    for (const message of messagesArray.slice(-15)) {
      const author =
        message.member?.displayName ||
        message.author?.globalName ||
        message.author?.username ||
        "Unknown";
      if (message.content) {
        conversationContext += `${author}: ${message.content}\n`;
      }
    }
  }
  return conversationContext;
}

/** What MessageConstants tells about a person; "" when it knows nothing. */
function describeKnownInfo(person: SelectedMember): string {
  const usernameLower = person.username.toLowerCase();
  const displayNameLower = person.displayName.toLowerCase();
  const matchedContext = MessageConstant.customContextWhitemane?.find(
    (context: CustomContext) => {
      const keywords = context.keywords
        .split(",")
        .map((k: string) => k.trim().toLowerCase());
      return (
        keywords.includes(usernameLower) || keywords.includes(displayNameLower)
      );
    },
  );
  if (!matchedContext) return "";
  return `\n### KNOWN INFO ABOUT ${person.displayName.toUpperCase()}:\n${matchedContext.description}`;
}

/** What Prism remembers of a person; what it gave before failing, if it fails. */
async function describeMemories(
  guildId: string,
  person: SelectedMember,
): Promise<string> {
  let peopleContext = "";
  try {
    const memoryResult = await PrismService.searchMemories({
      guildId,
      userIds: [person.id],
      queryText: person.displayName,
      limit: 3,
    });
    if (memoryResult?.memories && memoryResult.memories.length > 0) {
      peopleContext += `\n### YOUR MEMORIES ABOUT ${person.displayName.toUpperCase()}:`;
      for (const memory of memoryResult.memories) {
        const createdDate = new Date(memory.createdAt);
        const timeAgo = TemporalHelpers.toRelative(
          TemporalHelpers.fromJSDate(createdDate),
        );
        peopleContext += `\n- ${memory.content} (remembered ${timeAgo})`;
      }
    }
  } catch (memoryErr: unknown) {
    consoleLog(
      "!",
      `[RandomTagJob] Memory retrieval for ${person.displayName} failed: ${(memoryErr as Error).message}`,
    );
  }
  return peopleContext;
}

/** Custom context and memories for each tagged person. */
export async function describePeople(
  guildId: string,
  selectedMembers: SelectedMember[],
): Promise<string> {
  let peopleContext = "";
  for (const person of selectedMembers) {
    peopleContext += describeKnownInfo(person);
    peopleContext += await describeMemories(guildId, person);
  }
  return peopleContext;
}

const namesAndTags = (selectedMembers: SelectedMember[]) =>
  selectedMembers
    .map((s: SelectedMember) => `${s.displayName} (<@${s.id}>)`)
    .join(", ");

/**
 * Build the job-specific task description. The LUPOS persona
 * (personality, capabilities, guild flavor) is assembled
 * server-side by Prism's AgentPersonaRegistry — we only send
 * the runtime task context.
 */
export function buildTaskDescription(selectedMembers: SelectedMember[]) {
  const tagsList = selectedMembers
    .map((s: SelectedMember) => `<@${s.id}>`)
    .join(" ");
  const namesList = namesAndTags(selectedMembers);
  return `# SPECIAL TASK: INITIATE GROUP CONVERSATION
You are NOT replying to someone — YOU are starting the conversation.
You are tagging MULTIPLE people and pulling ALL of them into whatever is being discussed.
The people you are tagging are: ${namesList}

## RULES:
- You MUST tag ALL of them in your message: ${tagsList}
- STAY ON TOPIC with the ongoing conversation. Read the recent chat context carefully and make your message RELEVANT to what people are currently discussing.
- Pull ALL tagged people INTO the current topic — pit them against each other, ask them to weigh in, start a debate, or drag them all into it together
- Address them as a GROUP but also call out individuals by name for maximum engagement
- If there IS an active conversation, your message MUST relate to it. Do NOT change the subject randomly.
- If there is NO recent conversation, THEN you can be random and chaotic
- Keep it to TWO to THREE sentences max
- Be in-character: sassy, high, cat-cosplaying wolf energy
- If you have memories or known info about them, USE IT to make the tags personal and specific
- DO NOT explain why you're tagging them — just do it like it's the most natural thing in the world`;
}

/** The user message; memory/context strings travel in it. */
export function buildUserMessage(
  selectedMembers: SelectedMember[],
  peopleContext: string,
  conversationContext: string,
) {
  const namesList = namesAndTags(selectedMembers);
  let userMessage = `Generate a message tagging ${namesList}. You're initiating a group conversation. Be chaotic and in-character. Make sure you involve all of them.`;
  userMessage += `\n\n## PEOPLE CONTEXT:${peopleContext || "\nNo specific info available."}`;
  userMessage += `\n\n${conversationContext ? `## RECENT CHAT CONTEXT (STAY ON THIS TOPIC):\n${conversationContext}` : "## No recent messages — just vibe and be chaotic."}`;
  return userMessage;
}
