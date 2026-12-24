// ============================================================
// ReplySender — posting a finished reply
// ============================================================
// The text goes out in Discord-sized messages, his files on the last one.
// Files are refused for reasons the words are not (no permission to
// attach, too large): then the words go out without them, and he says
// what is missing. Nothing more is posted once the asker has deleted
// their message.
// ============================================================

import {
  type AttachmentPayload,
  type Message,
  RESTJSONErrorCodes,
  SnowflakeUtil,
  type TextChannel,
} from "discord.js";

import DiscordState from "#root/services/discord/DiscordState.ts";
import { replyChunks } from "#root/services/discord/ReplyChunks.ts";
import {
  mentionOptions,
  type ReplyDelivery,
} from "#root/services/discord/ReplyDelivery.ts";
import {
  gatherMedia,
  MESSAGE_MAX_CHARS,
} from "#root/services/discord/ReplyMedia.ts";

class DeletedWhilePostingError extends Error {
  constructor(messageId: string) {
    super(`Message ${messageId} was deleted before its reply was posted`);
    this.name = "DeletedWhilePostingError";
  }
}

/**
 * Whether a post failed because there is nobody left to answer: the
 * message or its channel is gone, or closed to him. Replying to a deleted
 * message is refused as an invalid form that names the unknown message.
 */
export function isTargetGone(error: unknown): boolean {
  if (error instanceof DeletedWhilePostingError) return true;
  const { code, message } = (error ?? {}) as {
    code?: unknown;
    message?: unknown;
  };
  const { UnknownChannel, UnknownMessage, MissingAccess } = RESTJSONErrorCodes;
  return (
    [UnknownChannel, UnknownMessage, MissingAccess].includes(code as number) ||
    /UNKNOWN_MESSAGE\b/.test(String(message))
  );
}

/** What a reply is made of. */
export interface OutgoingReply {
  text: string | null;
  /** A picture that came with the answer itself. */
  image: Buffer | null;
  imagePrompt: string | null;
  audioRef?: string | null;
  videoUrl?: string | null;
  imageUrl?: string | null;
}

interface Post {
  content?: string;
  files: AttachmentPayload[];
}

/**
 * Post a reply and return its messages in order. Throws when a message
 * with no files on it could not be posted, and when the asker's message
 * is gone (isTargetGone).
 */
export async function sendReply(
  message: Message,
  { text, ...media }: OutgoingReply,
  {
    how,
    uploadLimitBytes,
    delivery,
  }: {
    how: "send" | "reply";
    uploadLimitBytes: number;
    /** Who gets pinged; without one, Discord's defaults. */
    delivery?: ReplyDelivery;
  },
): Promise<Message[]> {
  const sent: Message[] = [];
  const post = async (options: Post, asReply = how === "reply") => {
    if (DiscordState.isMessageCancelled(message.id)) {
      throw new DeletedWhilePostingError(message.id);
    }
    const payload = { ...options, ...(delivery && mentionOptions(delivery)) };
    const posted = asReply
      ? await message.reply(payload)
      : await (message.channel as TextChannel).send(payload);
    sent.push(posted);
    return posted;
  };
  const inMessages = (lines: string[]): string[] =>
    lines.length ? replyChunks(lines.join("\n"), MESSAGE_MAX_CHARS) : [];
  /** One post, without its files when Discord will not take them. */
  const postAtLeastTheWords = async (
    options: Post,
    insteadOfFiles: () => Promise<string[]>,
  ): Promise<string[]> => {
    // An upload that broke off may have arrived: Discord then answers the
    // second post with the first, files and all, instead of posting it.
    const once = {
      nonce: SnowflakeUtil.generate().toString(),
      enforceNonce: true,
    };
    try {
      await post({ ...options, ...(options.files.length > 0 && once) });
      return [];
    } catch (error: unknown) {
      if (!options.files.length || isTargetGone(error)) throw error;
      console.warn(
        `📎 [ReplySender] The files for ${message.id} were refused: ${String(error)}`,
      );
      const { content } = options;
      const [words, ...more] = content
        ? [content]
        : inMessages(await insteadOfFiles());
      const posted = await post({ content: words, files: [], ...once });
      if (posted.attachments?.size) return [];
      return content ? insteadOfFiles() : more;
    }
  };

  const { files, notes, notesForRefusedFiles } = await gatherMedia({
    ...media,
    uploadLimitBytes,
  });

  // Media with no text: what could not be attached is the body.
  const body: (string | undefined)[] = inMessages(text ? [text] : notes);
  if (!body.length) body.push(undefined);
  const refused: string[] = [];
  for (const [index, content] of body.entries()) {
    const isLast = index === body.length - 1;
    refused.push(
      ...(await postAtLeastTheWords(
        { content, files: isLast ? files : [] },
        notesForRefusedFiles,
      )),
    );
  }
  // Their own messages, so they never push a chunk past Discord's limit.
  const after = [...(text ? notes : []), ...refused];
  for (const content of inMessages(after)) {
    await post({ content, files: [] }, how === "reply" && !sent.length);
  }
  return sent;
}
