import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
import { Events } from "discord.js";
import type { Client } from "discord.js";
import type { MongoClient } from "mongodb";
import DeletedThreads from "../DeletedThreads.ts";

vi.mock("#root/services/DiscordUtilityService.ts", () => ({
  runEventHandler: (_name: string, handler: () => Promise<void>) => handler(),
}));

const updateMany = vi.fn();
const collection = vi.fn(() => ({ updateMany }));
const mongo = { db: () => ({ collection }) } as unknown as MongoClient;
let client: EventEmitter;

beforeEach(() => {
  updateMany.mockReset();
  client = new EventEmitter();
  DeletedThreads.listen(client as unknown as Client, mongo);
});

it("marks everything written in a deleted thread as deleted", () => {
  client.emit(Events.Raw, {
    t: "THREAD_DELETE",
    d: { id: "22", guild_id: "1", parent_id: "21", type: 11 },
  });
  expect(collection).toHaveBeenCalledWith("Messages");
  expect(updateMany.mock.calls).toEqual([
    [
      { guildId: "1", channelId: "22", isDeleted: { $ne: true } },
      { $set: { isDeleted: true, deletedAt: expect.any(Date) } },
    ],
  ]);
});

it("leaves an archived thread, and a deleted channel, as they are", () => {
  const thread = { id: "22", guild_id: "1", type: 11 };
  const archived = { ...thread, thread_metadata: { archived: true } };
  client.emit(Events.Raw, { t: "THREAD_UPDATE", d: archived });
  client.emit(Events.Raw, { t: "CHANNEL_DELETE", d: { ...thread, type: 0 } });
  expect(updateMany).not.toHaveBeenCalled();
});
