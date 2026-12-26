// The jukebox: what the "now playing" message shows each second and which
// buttons it offers, and what a five-second voice recording leaves behind.

import fs from "node:fs";
import { PassThrough } from "node:stream";
import { Collection } from "discord.js";

const voice = vi.hoisted(() => ({
  connection: undefined as unknown,
  player: undefined as unknown,
}));
const converted = vi.hoisted(() => [] as [string, string][]);
const search = vi.hoisted(() => vi.fn());
const source = vi.hoisted(() => ({
  silent: false,
  /** The videos without sound, by address. */
  mute: new Set<string>(),
  /** What reading about a video waits for first. */
  loading: undefined as Promise<void> | undefined,
}));

vi.mock("@discordjs/voice", () => ({
  joinVoiceChannel: () => voice.connection,
  createAudioPlayer: () => voice.player,
  createAudioResource: () => ({ volume: { setVolume: vi.fn() } }),
  AudioPlayerStatus: {
    Idle: "idle",
    Playing: "playing",
    Buffering: "buffering",
    Paused: "paused",
  },
  StreamType: { Arbitrary: "arbitrary" },
  EndBehaviorType: { AfterSilence: 1 },
}));
vi.mock("play-dl", () => ({ default: { search } }));
vi.mock("@distube/ytdl-core", () => ({
  default: Object.assign(() => ({}), {
    validateURL: () => true,
    getInfo: async (url: string) => {
      await source.loading;
      return {
        formats: [
          {
            hasAudio: !source.silent && !source.mute.has(url),
            audioBitrate: 128,
            itag: 140,
          },
        ],
      };
    },
  }),
}));
vi.mock("prism-media", async () => {
  const { PassThrough: Through } = await import("node:stream");
  return { default: { opus: { Decoder: class extends Through {} } } };
});
vi.mock("fluent-ffmpeg", () => ({
  default: () => {
    let pcmPath = "";
    let mp3Path = "";
    let end = () => {};
    const command = {
      input: (from: string) => ((pcmPath = from), command),
      inputOptions: () => command,
      output: (to: string) => ((mp3Path = to), command),
      audioCodec: () => command,
      audioBitrate: () => command,
      on: (event: string, listener: () => void) => {
        if (event === "end") end = listener;
        return command;
      },
      run: () => {
        converted.push([pcmPath, mp3Path]);
        end();
      },
    };
    return command;
  },
}));
vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  default: {
    getNameFromItem: (item: { author: { username: string } }) =>
      item.author.username,
  },
}));

const { default: YouTubeService } = await import("../YouTubeService.ts");
// Loaded once beforehand: the first of two imports at the same time could
// otherwise get the real converter.
await import("fluent-ffmpeg");

const BOT_ID = "1";
const client = { user: { id: BOT_ID } } as never;

const video = (title: string, durationRaw = "1:00", durationInSec = 60) => ({
  title,
  url: `https://youtu.be/${title}`,
  durationRaw,
  durationInSec,
  thumbnails: [{ url: "https://img.test/small.png" }],
});

function fakePlayer() {
  return {
    state: {
      status: "playing",
      resource: { playbackDuration: 30_000, volume: { setVolume: vi.fn() } },
    },
    removeAllListeners: vi.fn(),
    on: vi.fn(),
    play: vi.fn(),
    stop: vi.fn(),
  };
}

let shown: { edit: ReturnType<typeof vi.fn> }[];

function fakeMessage(content: string, username = "ana") {
  const members = new Collection([
    ["2", { id: "2", user: { id: "2", bot: false } }],
    [BOT_ID, { id: BOT_ID, user: { id: BOT_ID, bot: true } }],
  ]);
  return {
    content,
    author: {
      id: "2",
      username,
      globalName: null,
      displayAvatarURL: () => "https://img.test/ana.png",
    },
    guild: { id: "7", voiceAdapterCreator: {} },
    member: {
      voice: {
        channel: {
          id: "8",
          members,
          permissionsFor: () => ({ has: () => true }),
        },
      },
    },
    channel: {
      send: vi.fn(async ({ embeds }: { embeds: unknown[] }) => {
        const message = {
          embeds: embeds.map((data) => ({ data })),
          edit: vi.fn(async () => {}),
        };
        shown.push(message);
        return message;
      }),
    },
    reply: vi.fn(async (_line: string) => ({ edit: vi.fn(async () => {}) })),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const method of ["log", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  shown = [];
  source.silent = false;
  source.mute.clear();
  source.loading = undefined;
  converted.length = 0;
  voice.player = fakePlayer();
  voice.connection = {
    state: { status: "ready" },
    subscribe: vi.fn(),
    destroy: vi.fn(),
  };
});

afterEach(async () => {
  await YouTubeService.buttonStop();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the now playing message", () => {
  const play = async (title: string, username?: string) => {
    search.mockResolvedValueOnce([video(title)]);
    const message = fakeMessage(`!play ${title}`, username);
    await YouTubeService.searchAndPlay(client, message as never);
    return message;
  };
  /** What the last message sent was last edited to. */
  const panel = async () => {
    await vi.advanceTimersByTimeAsync(1000);
    const { embeds, components } = shown.at(-1)!.edit.mock.lastCall![0];
    return {
      embed: embeds[0],
      rows: components.map((row: { toJSON: () => { components: object[] } }) =>
        row.toJSON().components.map((button) => {
          const { custom_id, label, disabled } = button as Record<
            string,
            unknown
          >;
          return [custom_id, label, disabled ?? false];
        }),
      ),
    };
  };

  it("opens with the song, the volume and an empty queue", async () => {
    const message = await play("first");
    expect(message.channel.send).toHaveBeenCalledExactlyOnceWith({
      embeds: [
        {
          color: 0x0099ff,
          title: "Now Playing",
          url: "https://youtu.be/first",
          description: "first",
          fields: [
            { name: "", value: "", inline: false },
            { name: "", value: "Volume: 5%" },
            {
              name: "Up Next",
              value: "No songs in the queue.",
              inline: false,
            },
          ],
          footer: { text: "▶ 0:30 / 1:00" },
          author: { name: "ana", icon_url: "https://img.test/ana.png" },
          image: { url: "https://img.test/small.png" },
        },
      ],
    });
  });

  it("shows how far the song is, with nothing to skip to", async () => {
    await play("first");
    const { embed, rows } = await panel();
    expect(embed.title).toBe("Now Playing");
    expect(embed.fields).toEqual([
      {
        name: "\u200b",
        value: `\`\`\`\n${"█".repeat(22)}${"░".repeat(23)}\n0:30 ${"─".repeat(35)} 1:00\n\`\`\``,
      },
      {
        name: "\u200b",
        value: "`🔊 5% | Queue: 0 | Requested by @ana`",
        inline: true,
      },
      { name: "Up Next", value: "No songs in the queue.", inline: false },
    ]);
    expect(rows).toEqual([
      [
        ["empty", "⠀⠀⠀⠀⠀⠀", true],
        ["back", "⏮️", true],
        ["pause", "⏸️", false],
        ["next", "⏭️", true],
        ["empty2", "⠀⠀⠀⠀⠀⠀", true],
      ],
      [
        ["empty3", "⠀⠀", true],
        ["volumeDown", "Volume Down ⬇️", false],
        ["volumeLevel", "🔊 5%", true],
        ["volumeUp", "⬆️ Volume Up", false],
        ["empty4", "⠀⠀", true],
      ],
    ]);
  });

  it("follows the queue, the volume and a pause", async () => {
    await play("first");
    const second = await play("second", "bo");
    expect(second.reply).toHaveBeenCalledWith(
      "Added to queue: **second** (1:00) - Position #1",
    );
    await YouTubeService.setVolumeByAmount(5);
    (voice.player as { state: { status: string } }).state.status = "paused";
    const { embed, rows } = await panel();
    expect(embed.fields.slice(1)).toEqual([
      {
        name: "\u200b",
        value: "`🔊 10% | Queue: 1 | Requested by @ana`",
        inline: true,
      },
      { name: "Up Next", value: "`1. second (1:00) @bo`", inline: false },
    ]);
    expect(rows[0].slice(2, 4)).toEqual([
      ["resume", "▶️", false],
      ["next", "⏭️", false],
    ]);
    expect(rows[1][2]).toEqual(["volumeLevel", "🔊 10%", true]);
    await YouTubeService.setVolumeByAmount(-5);
  });

  it("stops updating a message that is gone", async () => {
    await play("first");
    const edit = shown[0].edit.mockRejectedValue(new Error("Unknown Message"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(edit).toHaveBeenCalledOnce();
  });
});

describe("a video without sound", () => {
  it("is passed over, and the next song still plays", async () => {
    const playing = (title: string) => {
      search.mockResolvedValue([video(title)]);
      const request = fakeMessage(`!play ${title}`);
      return YouTubeService.searchAndPlay(client, request as never).then(
        () => request,
      );
    };
    source.silent = true;
    const refused = await playing("mute");
    expect(refused.reply).toHaveBeenCalledWith(
      "No audio format found for this video!",
    );

    source.silent = false;
    await playing("loud");
    expect(
      (voice.player as ReturnType<typeof fakePlayer>).play,
    ).toHaveBeenCalledOnce();
  });
});

describe("a notice Discord does not take", () => {
  const request = async (title: string, message = fakeMessage("")) => {
    search.mockResolvedValueOnce([video(title)]);
    message.content = `!play ${title}`;
    await YouTubeService.searchAndPlay(client, message as never);
    return message;
  };
  const player = () => voice.player as ReturnType<typeof fakePlayer>;
  /** What the player runs when a song ends, or breaks off. */
  const listener = (event: string) =>
    player().on.mock.calls.findLast(([name]) => name === event)![1];
  const connected = () =>
    expect(
      (voice.connection as { destroy: () => void }).destroy,
    ).not.toHaveBeenCalled();

  it("does not stop the songs behind a video without sound", async () => {
    source.mute.add("https://youtu.be/mute");
    const first = await request("first");
    await request("mute");
    await request("last");
    first.reply.mockRejectedValue(new Error("Missing Access"));
    await listener("idle")();
    expect(first.reply).toHaveBeenCalledWith(
      "No audio format found for this video!",
    );
    expect(player().play).toHaveBeenCalledTimes(2);
    connected();
  });

  it("does not skip the song behind one that broke off", async () => {
    const first = await request("first");
    await request("second");
    await request("third");
    first.channel.send.mockRejectedValueOnce(new Error("Missing Access"));
    // The player reports the error, then goes idle.
    await Promise.all([
      listener("error")(new Error("stream closed")),
      listener("idle")(),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(player().play).toHaveBeenCalledTimes(2);
    expect(shown.at(-1)).toMatchObject({
      embeds: [{ data: { description: "second" } }],
    });
    connected();
  });

  it("does not stop the song whose panel it was", async () => {
    const message = fakeMessage("");
    message.channel.send.mockRejectedValueOnce(new Error("Missing Access"));
    await request("first", message);
    await vi.advanceTimersByTimeAsync(3000);
    expect(player().play).toHaveBeenCalledOnce();
    connected();
    // The next request posts a panel again.
    const next = await request("second");
    expect(next.reply).toHaveBeenCalledWith(
      "Added to queue: **second** (1:00) - Position #1",
    );
    expect(shown).toHaveLength(1);
    // It names the song that plays, not the one just asked for.
    expect(shown[0]).toMatchObject({
      embeds: [
        {
          data: {
            title: "Now Playing",
            description: "first",
            url: "https://youtu.be/first",
          },
        },
      ],
    });
  });

  it("leaves a newer panel running when it comes too late", async () => {
    const message = fakeMessage("");
    let refuse = (_error: Error) => {};
    message.channel.send.mockReturnValueOnce(
      new Promise((_resolve, reject) => (refuse = reject)),
    );
    const opening = request("first", message);
    await vi.advanceTimersByTimeAsync(0);
    await request("second");
    refuse(new Error("Missing Access"));
    await opening;
    await vi.advanceTimersByTimeAsync(2000);
    expect(shown).toHaveLength(1);
    expect(shown[0].edit).toHaveBeenCalledTimes(2);
  });

  it("leaves a newer panel running when it was taken late", async () => {
    const message = fakeMessage("");
    const late = { embeds: [{ data: {} }], edit: vi.fn(async () => {}) };
    let take = (_panel: typeof late) => {};
    message.channel.send.mockReturnValueOnce(
      new Promise((resolve) => (take = resolve as never)),
    );
    const opening = request("first", message);
    await vi.advanceTimersByTimeAsync(0);
    await request("second");
    take(late);
    await opening;
    await vi.advanceTimersByTimeAsync(2000);
    expect(late.edit).not.toHaveBeenCalled();
    expect(shown[0].edit).toHaveBeenCalledTimes(2);
  });

  it("stands still when the song it announced cannot be loaded", async () => {
    let fail = (_error: Error) => {};
    source.loading = new Promise((_resolve, reject) => (fail = reject));
    const opening = request("first");
    await vi.advanceTimersByTimeAsync(0);
    await request("second");
    await vi.advanceTimersByTimeAsync(1000);
    expect(shown[0].edit).toHaveBeenCalledOnce();
    fail(new Error("Video unavailable"));
    const first = await opening;
    expect(first.reply).toHaveBeenCalledWith(
      "An error occurred while processing the queue!",
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(shown[0].edit).toHaveBeenCalledOnce();
  });

  it("starts nothing when the jukebox was stopped meanwhile", async () => {
    const message = fakeMessage("");
    const late = { embeds: [{ data: {} }], edit: vi.fn(async () => {}) };
    let take = (_panel: typeof late) => {};
    message.channel.send.mockReturnValueOnce(
      new Promise((resolve) => (take = resolve as never)),
    );
    const opening = request("first", message);
    await vi.advanceTimersByTimeAsync(0);
    await YouTubeService.buttonStop();
    take(late);
    await opening;
    await vi.advanceTimersByTimeAsync(2000);
    expect(late.edit).not.toHaveBeenCalled();
  });
});

describe("!record", () => {
  it("asks for a voice channel", async () => {
    const message = fakeMessage("!record");
    message.member.voice.channel = null as never;
    await YouTubeService.recordVoiceInVoiceChannel(client, message as never);
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      "You need to be in a voice channel!",
    );
  });

  it("mixes who is there for five seconds and posts one file", async () => {
    const files = new Map<string, Buffer[]>();
    vi.spyOn(fs, "existsSync").mockReturnValue(true);
    vi.spyOn(fs, "statSync").mockReturnValue({ size: 10 } as never);
    const unlink = vi.spyOn(fs, "unlinkSync").mockReturnValue(undefined);
    vi.spyOn(fs, "createWriteStream").mockImplementation(((path: string) => {
      const chunks: Buffer[] = [];
      files.set(path, chunks);
      return new PassThrough().on("data", (chunk) => chunks.push(chunk));
    }) as never);
    const speaking = new Map<string, (userId: string) => void>();
    const streams: [string, PassThrough][] = [];
    Object.assign(voice.connection as object, {
      receiver: {
        speaking: {
          on: (event: string, listener: (userId: string) => void) =>
            speaking.set(event, listener),
        },
        subscribe: (userId: string) => {
          const stream = new PassThrough();
          streams.push([userId, stream]);
          return stream;
        },
      },
    });
    const message = fakeMessage("!record");
    await YouTubeService.recordVoiceInVoiceChannel(client, message as never);
    expect(message.reply).toHaveBeenCalledExactlyOnceWith(
      "🔴 Recording started for the next **5 seconds**!",
    );
    // A member who starts to speak later joins the recording, once.
    speaking.get("start")!("3");
    speaking.get("start")!("3");
    // Each has a file of their own and a voice in the mix; the bot has none.
    expect(streams.map(([userId]) => userId)).toEqual(["2", "2", "3", "3"]);

    const loudness = (sample: number) => {
      const chunk = Buffer.alloc(3840);
      for (let at = 0; at < chunk.length; at += 2)
        chunk.writeInt16LE(sample, at);
      return chunk;
    };
    streams[1][1].write(loudness(100));
    streams[3][1].write(loudness(300));
    await vi.advanceTimersByTimeAsync(40);
    const [combinedPath] = files.keys();
    expect(combinedPath).toMatch(/\/src\/recordings\/combined-\d+\.pcm$/);
    expect(Buffer.concat(files.get(combinedPath)!)).toEqual(loudness(200));

    await vi.advanceTimersByTimeAsync(6000);
    const mp3Path = combinedPath.replace(".pcm", ".mp3");
    expect(converted).toContainEqual([combinedPath, mp3Path]);
    expect(unlink).toHaveBeenCalledWith(combinedPath);
    const posted = await message.reply.mock.results[0].value;
    const { content, embeds, files: attached } = posted.edit.mock.calls[0][0];
    expect(content).toBe("");
    expect(attached[0].attachment).toBe(mp3Path);
    expect(embeds[0].toJSON()).toEqual({
      title: "Audio Recording",
      description: "Requested by <@2> in <#8>",
      fields: [{ name: "Users Recorded", value: "<@2>" }],
      color: 0x00ff00,
    });
    // It is over: nobody else is recorded.
    speaking.get("start")!("4");
    expect(streams).toHaveLength(4);
  });
});
