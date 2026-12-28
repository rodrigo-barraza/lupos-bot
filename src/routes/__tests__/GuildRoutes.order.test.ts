// ============================================================
// GuildRoutes.order.test.ts — which routes exist, in which order
// ============================================================
// Express answers with the first route that matches, and the check that
// Discord is ready guards only what is registered after it.
// ============================================================

import { expect, it, vi } from "vitest";

vi.mock("#root/config.ts", () => ({ default: {} }));
vi.mock("#root/services/MongoService.ts", () => ({ default: {} }));
vi.mock("#root/services/DmCampaignService.ts", () => ({ default: {} }));
vi.mock("#root/services/PrismService.ts", () => ({ default: {} }));

const { default: guildRoutes } = await import("#root/routes/GuildRoutes.ts");

it("registers the readiness check first, then every route in order", () => {
  const registered = guildRoutes.stack.map(({ route }) =>
    route
      ? route.stack.map(({ method }) => `${method} ${route.path}`).join(" + ")
      : "middleware",
  );
  expect(registered).toEqual([
    "middleware",
    "get /guild/channels",
    "get /guild/members",
    "post /guild/rescrape",
    "post /guild/dm-campaign/seed",
    "post /guild/dm-campaign/start",
    "post /guild/dm-campaign/pause",
    "get /guild/dm-campaign/status",
    "get /guild/rescrape/status",
    "post /guild/backfill-media",
    "get /guild/backfill-media/status",
    "get /guild/emojis",
    "post /guild/react",
    "get /guild/visible-channels",
    "get /guild/channel-recap",
    "post /guild/poll",
    "post /guild/thread",
    "post /guild/reminders",
    "get /guild/reminders",
    "post /guild/reminders/cancel",
    "post /guild/nickname",
    "post /guild/look/change",
    "post /guild/look/manage",
    "post /guild/look/cast",
    "post /guild/pin",
    "post /guild/unpin",
    "get /bot/emotion-history",
    "get /bot/stats",
    "get /bot/avatar/:key",
    "get /bot/guilds",
    "get /bot/activity",
    "get /guild/heatmap",
    "get /guild/mentions",
    "get /guild/leaderboard",
    "get /guild/word-frequencies",
    "get /guild/voice-members",
    "get /guild/user-profile",
    "get /guild/channel-stats",
    "get /gold/balance",
    "post /gold/give",
    "post /gold/mug",
  ]);
});
