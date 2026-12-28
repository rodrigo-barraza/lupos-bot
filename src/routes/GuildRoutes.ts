// ============================================================
// Lupos — Guild Data HTTP Routes
// ============================================================
// Exposes live Discord guild data (channels, members) via REST
// endpoints. Uses the Discord.js client's cache for real-time
// presence and member information.
// ============================================================

import { Router } from "express";
import type { Request, Response, NextFunction } from "express";

import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";
import {
  postPoll,
  unpin,
  openThread,
  pin,
  addReminder,
  listReminders,
  cancelReminder,
  changeNickname,
} from "#root/routes/guild/ActionRoutes.ts";
import {
  startRescrape,
  rescrapeStatus,
  startMediaBackfill,
  mediaBackfillStatus,
} from "#root/routes/guild/ArchiveJobRoutes.ts";
import { botActivity } from "#root/routes/guild/BotActivityRoutes.ts";
import {
  emotionHistory,
  botStats,
  botAvatar,
  listGuilds,
} from "#root/routes/guild/BotRoutes.ts";
import {
  listChannels,
  listEmojis,
  visibleChannels,
  recapChannel,
  voiceMembers,
} from "#root/routes/guild/ChannelRoutes.ts";
import {
  seedDmCampaign,
  startDmCampaign,
  pauseDmCampaign,
  dmCampaignStatus,
} from "#root/routes/guild/DmCampaignRoutes.ts";
import {
  goldBalance,
  giveGold,
  mugGold,
} from "#root/routes/guild/GoldRoutes.ts";
import {
  postLookCast,
  postLookChange,
  postLookManagement,
} from "#root/routes/guild/LookRoutes.ts";
import { listMembers } from "#root/routes/guild/MemberRoutes.ts";
import { react } from "#root/routes/guild/ReactionRoutes.ts";
import {
  heatmap,
  mentions,
  leaderboard,
  wordFrequencies,
  channelStats,
} from "#root/routes/guild/StatsRoutes.ts";
import { userProfile } from "#root/routes/guild/UserProfileRoutes.ts";

const router = Router();

/** Whether the bot is logged in; getClient throws before it is created. */
function isBotReady(): boolean {
  try {
    return DiscordWrapper.getClient("lupos").isReady();
  } catch {
    return false;
  }
}

/**
 * Middleware: reject requests if the Discord client isn't ready yet.
 * Prevents 500s from a missing client or an empty guild cache while the
 * bot starts. Every route below can count on the client.
 */
router.use((req: Request, res: Response, next: NextFunction) => {
  if (!isBotReady()) {
    res.set("Retry-After", "5");
    return res.status(503).json({ error: "Discord client is not ready yet" });
  }
  next();
});

// Express takes the first route that matches, in this order. What a route
// reads and answers is told beside its handler, in ./guild.
router.get("/guild/channels", listChannels);
router.get("/guild/members", listMembers);
router.post("/guild/rescrape", startRescrape);
router.post("/guild/dm-campaign/seed", seedDmCampaign);
router.post("/guild/dm-campaign/start", startDmCampaign);
router.post("/guild/dm-campaign/pause", pauseDmCampaign);
router.get("/guild/dm-campaign/status", dmCampaignStatus);
router.get("/guild/rescrape/status", rescrapeStatus);
router.post("/guild/backfill-media", startMediaBackfill);
router.get("/guild/backfill-media/status", mediaBackfillStatus);
router.get("/guild/emojis", listEmojis);
router.post("/guild/react", react);
router.get("/guild/visible-channels", visibleChannels);
router.get("/guild/channel-recap", recapChannel);
router.post("/guild/poll", postPoll);
router.post("/guild/thread", openThread);
router.post("/guild/reminders", addReminder);
router.get("/guild/reminders", listReminders);
router.post("/guild/reminders/cancel", cancelReminder);
router.post("/guild/nickname", changeNickname);
router.post("/guild/look/change", postLookChange);
router.post("/guild/look/manage", postLookManagement);
router.post("/guild/look/cast", postLookCast);
router.post("/guild/pin", pin);
router.post("/guild/unpin", unpin);
router.get("/bot/emotion-history", emotionHistory);
router.get("/bot/stats", botStats);
router.get("/bot/avatar/:key", botAvatar);
router.get("/bot/guilds", listGuilds);
router.get("/bot/activity", botActivity);
router.get("/guild/heatmap", heatmap);
router.get("/guild/mentions", mentions);
router.get("/guild/leaderboard", leaderboard);
router.get("/guild/word-frequencies", wordFrequencies);
router.get("/guild/voice-members", voiceMembers);
router.get("/guild/user-profile", userProfile);
router.get("/guild/channel-stats", channelStats);
router.get("/gold/balance", goldBalance);
router.post("/gold/give", giveGold);
router.post("/gold/mug", mugGold);

export default router;
