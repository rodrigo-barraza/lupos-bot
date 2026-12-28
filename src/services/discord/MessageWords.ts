import type { Embed, Message } from "discord.js";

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
 * Every text a reader sees in a message: its own, its embeds', its poll's
 * and those of a message it forwards. What the content filter reads.
 */
export function visibleWords(message: Message): string[] {
  return [message, ...(message.messageSnapshots?.values() ?? [])]
    .flatMap(({ content, embeds, poll }) => [
      content,
      ...(embeds ?? []).flatMap(embedWords),
      poll?.question?.text,
      ...(poll?.answers?.map((answer) => answer.text) ?? []),
    ])
    .filter((text): text is string => Boolean(text));
}
