import type {
  Embed,
  Message,
  MessageSnapshot,
  PartialMessage,
} from "discord.js";

/** The fields of a message component that are shown as text. */
const COMPONENT_TEXTS = new Set([
  "content",
  "label",
  "description",
  "placeholder",
]);

/** Components nest: a container holds sections, which hold texts. */
function componentWords(data: unknown): string[] {
  if (!data || typeof data !== "object") return [];
  return Object.entries(data).flatMap(([key, value]) =>
    typeof value === "string"
      ? COMPONENT_TEXTS.has(key)
        ? [value]
        : []
      : componentWords(value),
  );
}

function embedWords(embed: Embed): (string | null | undefined)[] {
  return [
    embed.author?.name,
    embed.title,
    embed.description,
    embed.footer?.text,
    ...(embed.fields ?? []).flatMap(({ name, value }) => [name, value]),
  ];
}

/**
 * Every text a reader sees in a message: its own, its embeds', its
 * components', its poll's and those of a message it forwards. What the
 * content filter reads.
 */
export function visibleWords(message: Message): string[] {
  return [message, ...(message.messageSnapshots?.values() ?? [])]
    .flatMap(({ content, embeds, components, poll }) => [
      content,
      ...(embeds ?? []).flatMap(embedWords),
      ...(components ?? []).flatMap((part) => componentWords(part.toJSON())),
      poll?.question?.text,
      ...(poll?.answers?.map((answer) => answer.text) ?? []),
    ])
    .filter((text): text is string => Boolean(text));
}

/**
 * Whether a message, or one it forwards, has anything in it that can be
 * read or looked at.
 */
export function hasContent(
  message: Message | PartialMessage | MessageSnapshot,
): boolean {
  return Boolean(
    message.content ||
    message.attachments?.size ||
    message.embeds?.length ||
    message.components?.length ||
    message.poll ||
    message.messageSnapshots?.some(hasContent),
  );
}
