// ============================================================
// DmCampaignRoutes — the invite campaign over direct messages
// ============================================================

import type { Request, Response } from "express";
import { asyncHandler } from "@rodrigo-barraza/utilities-library/express";

import DmCampaignService from "#root/services/DmCampaignService.ts";

// ─── DM Campaign (manual invite-DM mechanism) ───────────────────
// Slowly DMs Crusader Strike members who aren't in Whitemane with an
// invite. All endpoints are owner-triggered (x-api-key on POSTs via
// the global apiAuth middleware). See DmCampaignService for pacing,
// crash safety, and auto-pause behavior.

// Body (all optional): { inviteUrl, messageVariants: ["...{name}...{invite}..."] }
export const seedDmCampaign = asyncHandler(
  async (req: Request, res: Response) => {
    try {
      const { inviteUrl, messageVariants } = req.body ?? {};
      const result = await DmCampaignService.seedCampaign({
        inviteUrl,
        messageVariants,
      });
      res.json(result);
    } catch (error: unknown) {
      console.error(
        "[guild/dm-campaign/seed] Error:",
        (error as Error).message,
      );
      res.status(500).json({
        error: "Failed to seed DM campaign",
        detail: (error as Error).message,
      });
    }
  },
);

export const startDmCampaign = asyncHandler(
  async (_req: Request, res: Response) => {
    try {
      const result = await DmCampaignService.startCampaign();
      res.json(result);
    } catch (error: unknown) {
      console.error(
        "[guild/dm-campaign/start] Error:",
        (error as Error).message,
      );
      res.status(400).json({
        error: "Failed to start DM campaign",
        detail: (error as Error).message,
      });
    }
  },
);

export const pauseDmCampaign = asyncHandler(
  async (req: Request, res: Response) => {
    try {
      const reason =
        typeof req.body?.reason === "string" ? req.body.reason : "manual";
      const result = await DmCampaignService.pauseCampaign(reason);
      res.json(result);
    } catch (error: unknown) {
      console.error(
        "[guild/dm-campaign/pause] Error:",
        (error as Error).message,
      );
      res.status(500).json({
        error: "Failed to pause DM campaign",
        detail: (error as Error).message,
      });
    }
  },
);

export const dmCampaignStatus = asyncHandler(
  async (_req: Request, res: Response) => {
    try {
      res.json(await DmCampaignService.getStatus());
    } catch (error: unknown) {
      console.error(
        "[guild/dm-campaign/status] Error:",
        (error as Error).message,
      );
      res.status(500).json({
        error: "Failed to get DM campaign status",
        detail: (error as Error).message,
      });
    }
  },
);
