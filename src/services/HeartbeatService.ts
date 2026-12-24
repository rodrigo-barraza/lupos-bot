// ============================================================
// HeartbeatService — dead-man's-switch heartbeat
// ============================================================
// Push-based liveness: ping an external monitor every minute and let the
// MONITOR alert when the pings stop. This catches what the pull-based
// /health probe cannot — a silently wedged process: one hung reply freezes
// the single global serial queue in every guild while HTTP still answers
// 200. The ping is gated on a queue-liveness self-check, so a WEDGE trips
// the switch the same way a crash does. The alert comes from the external
// watcher by design — a wedged bot can't report its own silence. A Discord
// gateway that stays disconnected trips it too: the process, its HTTP API
// and its scheduled jobs all keep running while the bot hears nothing. So
// does a database that stays away: nothing said is archived then.
//
// The same verdict answers /health (503 when not alive), which marks the
// container unhealthy. It never ends the process: Docker does not restart
// an unhealthy container, and a restart could not bring Mongo back.
//
// Two monitor flavors are supported, detected from the URL shape:
// - Uptime Kuma push URLs (…/api/push/<token>) — GET only, with
//   status=up|down and msg query params
//   (https://github.com/louislam/uptime-kuma — our self-hosted instance).
// - Healthchecks.io semantics (https://healthchecks.io/docs/) — POST the
//   reason to HEARTBEAT_URL, or to <url>/fail on a detected wedge so the
//   monitor alerts immediately instead of waiting out the grace period.
// ============================================================

import config from "#root/config.ts";
import type { MongoClient } from "mongodb";
import {
  archiveStalledSinceMs,
  keptWriteCount,
} from "#root/services/discord/ArchiveWrites.ts";
import DiscordState from "#root/services/discord/DiscordState.ts";
import { AGENT_STREAM_TIMEOUT_MS } from "#root/services/PrismService.ts";
import DiscordWrapper from "#root/wrappers/DiscordWrapper.ts";

const HEARTBEAT_INTERVAL_MILLISECONDS = 60_000;
const PING_TIMEOUT_MILLISECONDS = 10_000;

// A single reply can legitimately hold the queue for a whole agent turn,
// plus its preparation and posting: only past that is the queue wedged.
export const QUEUE_WEDGE_THRESHOLD_MILLISECONDS =
  AGENT_STREAM_TIMEOUT_MS + 2 * 60_000;

// The gateway resumes within seconds and a boot reaches READY in about a
// minute; one still down after this needs somebody to look (a refused
// token or intent is never retried, an outage has become a long one).
export const GATEWAY_DOWN_THRESHOLD_MILLISECONDS = 5 * 60_000;

// The stalls the database gets over by itself last a few minutes at most.
export const DATABASE_DOWN_THRESHOLD_MILLISECONDS = 5 * 60_000;

export interface LivenessSnapshot {
  isProcessingQueue: boolean;
  lastQueueActivityAtMs: number;
  queueDepth: number;
  /** When the Discord gateway connection was lost; null while connected. */
  gatewayDownSinceMs?: number | null;
  /** When Mongo stopped answering; null while it answers. */
  databaseDownSinceMs?: number | null;
}

export interface LivenessVerdict {
  alive: boolean;
  reason: string;
}

/**
 * Pure liveness check: a gateway or a database away for longer than its
 * threshold, or a wedged reply queue. The queue is wedged when it claims to
 * be processing but hasn't made progress (drain start or item completion)
 * within the threshold. An idle queue is always alive — the activity
 * stamp is refreshed when a drain starts, so a long quiet stretch
 * before a burst doesn't false-positive.
 */
export function evaluateLiveness(
  snapshot: LivenessSnapshot,
  nowMs: number,
  wedgeThresholdMs: number = QUEUE_WEDGE_THRESHOLD_MILLISECONDS,
  gatewayDownThresholdMs: number = GATEWAY_DOWN_THRESHOLD_MILLISECONDS,
): LivenessVerdict {
  if (snapshot.gatewayDownSinceMs != null) {
    const downMs = nowMs - snapshot.gatewayDownSinceMs;
    if (downMs > gatewayDownThresholdMs) {
      return {
        alive: false,
        reason: `Discord gateway disconnected for ${Math.round(downMs / 1000)}s`,
      };
    }
  }
  const databaseDownMs = nowMs - (snapshot.databaseDownSinceMs ?? nowMs);
  if (databaseDownMs > DATABASE_DOWN_THRESHOLD_MILLISECONDS) {
    return {
      alive: false,
      reason: `database not answering for ${Math.round(databaseDownMs / 1000)}s`,
    };
  }
  const stalledMs = nowMs - snapshot.lastQueueActivityAtMs;
  if (snapshot.isProcessingQueue && stalledMs > wedgeThresholdMs) {
    return {
      alive: false,
      reason: `reply queue wedged: no progress for ${Math.round(stalledMs / 1000)}s with ${snapshot.queueDepth} message(s) queued`,
    };
  }
  return { alive: true, reason: "ok" };
}

let heartbeatsFailingSinceMs: number | null = null;

/**
 * Follow the driver's own heartbeats to Mongo (one every ten seconds):
 * down from the first of a run of failures until the next success. Reading
 * them costs the database nothing.
 */
export function watchDatabase(client: MongoClient): void {
  client.on("serverHeartbeatFailed", () => {
    heartbeatsFailingSinceMs ??= Date.now();
  });
  client.on("serverHeartbeatSucceeded", () => {
    heartbeatsFailingSinceMs = null;
  });
}

/**
 * When Mongo stopped serving the bot. A stalled server can still answer
 * heartbeats while it takes no writes, so waiting archive writes count too.
 */
function databaseDownSinceMs(): number | null {
  const since = [heartbeatsFailingSinceMs, archiveStalledSinceMs()].filter(
    (sinceMs) => sinceMs !== null,
  );
  return since.length > 0 ? Math.min(...since) : null;
}

export function getLivenessSnapshot(): LivenessSnapshot {
  return {
    isProcessingQueue: DiscordState.isProcessingQueue,
    lastQueueActivityAtMs: DiscordState.lastQueueActivityAtMs,
    queueDepth: DiscordState.queuedData.length,
    gatewayDownSinceMs: DiscordWrapper.getGatewayDownSinceMs("lupos"),
    databaseDownSinceMs: databaseDownSinceMs(),
  };
}

const isoOrNull = (ms: number | null | undefined) =>
  ms ? new Date(ms).toISOString() : null;

/**
 * What GET /health answers. The queue gauges surface the wedge a plain 200
 * can't: one hung reply freezes the global serial drain while HTTP keeps
 * answering.
 */
export function buildHealthReport(
  snapshot: LivenessSnapshot = getLivenessSnapshot(),
  nowMs: number = Date.now(),
): { httpStatus: number; body: Record<string, unknown> } {
  const verdict = evaluateLiveness(snapshot, nowMs);
  return {
    httpStatus: verdict.alive ? 200 : 503,
    body: {
      status: verdict.alive ? "ok" : "wedged",
      reason: verdict.reason,
      queueDepth: snapshot.queueDepth,
      isProcessingQueue: snapshot.isProcessingQueue,
      lastQueueActivityAt: isoOrNull(snapshot.lastQueueActivityAtMs),
      gatewayDownSince: isoOrNull(snapshot.gatewayDownSinceMs),
      databaseDownSince: isoOrNull(snapshot.databaseDownSinceMs),
      archiveWritesWaiting: keptWriteCount(),
    },
  };
}

export interface PingRequest {
  url: string;
  method: "GET" | "POST";
  body?: string;
}

/**
 * Build the monitor ping from the verdict. Uptime Kuma push endpoints
 * accept GET only (POST 404s — verified against our instance), signalling
 * failure via status=down; Healthchecks-style monitors take a POST with
 * the reason as body and signal failure via the /fail URL variant.
 */
export function buildPingRequest(
  baseUrl: string,
  verdict: LivenessVerdict,
): PingRequest {
  const trimmedUrl = baseUrl.replace(/\/+$/, "");
  if (/\/api\/push\//.test(trimmedUrl)) {
    const status = verdict.alive ? "up" : "down";
    return {
      url: `${trimmedUrl}?status=${status}&msg=${encodeURIComponent(verdict.reason)}`,
      method: "GET",
    };
  }
  return {
    url: verdict.alive ? trimmedUrl : `${trimmedUrl}/fail`,
    method: "POST",
    body: verdict.reason,
  };
}

async function sendPing(): Promise<void> {
  const verdict = evaluateLiveness(getLivenessSnapshot(), Date.now());
  const ping = buildPingRequest(config.HEARTBEAT_URL as string, verdict);

  try {
    await fetch(ping.url, {
      method: ping.method,
      body: ping.body,
      signal: AbortSignal.timeout(PING_TIMEOUT_MILLISECONDS),
    });
    if (!verdict.alive) {
      console.warn(
        `💔 [HeartbeatService] Reported failure to monitor: ${verdict.reason}`,
      );
    }
  } catch (error: unknown) {
    // Monitor unreachable — nothing to do locally. Missing pings are the
    // monitor's own alert condition, so silence still raises the alarm.
    console.warn(
      `💔 [HeartbeatService] Ping failed: ${(error as Error).message}`,
    );
  }
}

let heartbeatInterval: ReturnType<typeof setInterval> | null = null;

const HeartbeatService = {
  /**
   * Start the heartbeat loop. No-op when HEARTBEAT_URL isn't configured
   * or the loop is already running.
   */
  startHeartbeat(): void {
    if (!config.HEARTBEAT_URL || heartbeatInterval) return;
    void sendPing();
    heartbeatInterval = setInterval(() => {
      void sendPing();
    }, HEARTBEAT_INTERVAL_MILLISECONDS);
    // Don't let the heartbeat keep a shutting-down process alive
    heartbeatInterval.unref?.();
    console.log(
      `💓 [HeartbeatService] Dead-man's-switch heartbeat started (every ${HEARTBEAT_INTERVAL_MILLISECONDS / 1000}s)`,
    );
  },

  stopHeartbeat(): void {
    if (heartbeatInterval) {
      clearInterval(heartbeatInterval);
      heartbeatInterval = null;
    }
  },

  watchDatabase,
  evaluateLiveness,
  getLivenessSnapshot,
  buildHealthReport,
  buildPingRequest,
};

export default HeartbeatService;
