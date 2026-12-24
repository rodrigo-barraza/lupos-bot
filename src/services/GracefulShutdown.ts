// ============================================================
// GracefulShutdown — end the process without losing what it holds
// ============================================================
// Docker kills the container ten seconds after SIGTERM. Within that, the
// reply being written gets a chance to be posted and the archive writes
// under way land; then the connections close.
// ============================================================

import type { Server } from "node:http";
import { sleep } from "@rodrigo-barraza/utilities-library";
import { settleArchiveWrites } from "#root/services/discord/ArchiveWrites.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import { errorMessage } from "#root/services/discord/errors.ts";
import MongoService from "#root/services/MongoService.ts";
import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";

export const REPLY_GRACE_MS = 5_000;
export const ARCHIVE_GRACE_MS = 2_500;
/** Whatever still hangs then is left: Docker's own limit is ten seconds. */
export const SHUTDOWN_LIMIT_MS = 9_000;

const POLL_MS = 100;

let shuttingDown = false;

/** The reply being written now; the queued ones could not be anyway. */
async function finishRunningReply(): Promise<void> {
  if (!DiscordState.isProcessingQueue) return;
  DiscordState.queuedData.length = 0;
  const running = DiscordState.lastQueueActivityAtMs;
  const deadline = Date.now() + REPLY_GRACE_MS;
  while (
    DiscordState.isProcessingQueue &&
    DiscordState.lastQueueActivityAtMs === running &&
    Date.now() < deadline
  ) {
    await sleep(POLL_MS);
  }
}

async function destroyClients(): Promise<void> {
  for (const { client, name } of DiscordWrapper.clients) {
    try {
      await client.destroy();
      console.log(`  ✓ Discord client "${name}" destroyed`);
    } catch {
      /* already closed */
    }
  }
}

/** Run every closing step in order, then exit. A second call is ignored. */
export async function shutDown(
  reason: string,
  exitCode: number,
  httpServer: Server | null,
): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 ${reason} — shutting down gracefully…`);
  setTimeout(() => {
    console.error("  ⚠️ Shutdown took too long, leaving the rest");
    process.exit(exitCode);
  }, SHUTDOWN_LIMIT_MS).unref?.();
  try {
    httpServer?.close();
    await finishRunningReply();
    // No event can start another write once the clients are gone.
    await destroyClients();
    await Promise.race([settleArchiveWrites(), sleep(ARCHIVE_GRACE_MS)]);
    await MongoService.closeAll();
    console.log("  ✓ MongoDB connections closed");
  } catch (error: unknown) {
    console.error(`  ⚠️ Error during shutdown: ${errorMessage(error)}`);
  }
  process.exit(exitCode);
}
