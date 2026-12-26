// ============================================================
// guesswho.quote.test.ts — which message is quoted, whose names are offered
// ============================================================

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  CHANNEL_ID,
  collection,
  rigRandom,
  runCommand,
  startOver,
} from "./support/gameHarness.ts";
import type { FakeGuild, FakeMember } from "./support/gameHarness.ts";

vi.mock(
  "#root/services/MongoService.ts",
  async () => (await import("./support/gameHarness.ts")).mongoServiceMock,
);

const { default: guesswho } = await import("../guesswho.ts");

const DECOYS = ["501", "502", "503", "504", "505", "506", "507"];
const QUOTE = "a quote that is long enough";

let guild: FakeGuild;
let alice: FakeMember;

beforeEach(() => {
  ({ guild, alice } = startOver());
});

afterEach(() => {
  vi.useRealTimers();
});

function archive(
  authorId: string,
  content: string,
  extra: Record<string, unknown> = {},
) {
  collection("Messages").documents.push({
    id: `m-${authorId}`,
    guildId: guild.id,
    channelId: CHANNEL_ID,
    author: { id: authorId, username: `user-${authorId}` },
    content,
    createdTimestamp: Date.now() - 1000,
    ...extra,
  });
}

const play = () => runCommand(guesswho.execute, alice);
const quoteOf = (message: Awaited<ReturnType<typeof play>>) =>
  message.embeds[0].data.description;

it("quotes neither the player, a bot, a command nor a short message", async () => {
  archive(alice.id, "the player wrote this line");
  archive("600", "a bot wrote this long line", {
    author: { id: "600", username: "robot", bot: true },
  });
  archive("601", "!command with many arguments");
  archive("602", "/command with many arguments");
  archive("603", ".command with many arguments");
  for (const id of DECOYS) archive(id, "nineteen characters");
  archive("500", QUOTE);
  expect(quoteOf(await play())).toContain(`> ${QUOTE}`);
});

it("offers eight names: the author and seven others, no bot and not the player", async () => {
  archive("500", QUOTE);
  archive(alice.id, "short");
  archive("600", "short", {
    author: { id: "600", username: "robot", bot: true },
  });
  for (const id of [...DECOYS, "508", "509"]) archive(id, "short");
  const text = JSON.stringify((await play()).components);
  const named = [...text.matchAll(/user-(\d+)/g)].map(([, id]) => id);
  expect(new Set(named).size).toBe(8);
  expect(named).toContain("500");
  expect(text).not.toContain("robot");
  expect(named).not.toContain(alice.id);
});

it("cuts a long quote at five hundred characters", async () => {
  rigRandom();
  archive("500", "a".repeat(700));
  for (const id of DECOYS) archive(id, "short");
  const quoted = /> (a+)/.exec(quoteOf(await play()) ?? "")?.[1] ?? "";
  expect(quoted.length).toBeGreaterThan(490);
  expect(quoted.length).toBeLessThanOrEqual(500);
});
