/**
 * HeartbeatService.test.ts
 *
 * Unit tests for the dead-man's-switch liveness check (pure logic only —
 * the ping loop itself is integration-level). The wedge scenario is the
 * documented failure mode: one hung reply freezes the single global serial
 * queue while the HTTP server keeps answering 200.
 * Pattern: https://healthchecks.io/docs/
 */

import { EventEmitter } from "node:events";
import { describe, it, expect, vi } from "vitest";
import {
  evaluateLiveness,
  buildHealthReport,
  buildPingRequest,
  getLivenessSnapshot,
  watchDatabase,
  DATABASE_DOWN_THRESHOLD_MILLISECONDS,
  GATEWAY_DOWN_THRESHOLD_MILLISECONDS,
  QUEUE_WEDGE_THRESHOLD_MILLISECONDS,
} from "../HeartbeatService.ts";
import { AGENT_STREAM_TIMEOUT_MS } from "../PrismService.ts";

const NOW = 10 * 60_000;

describe("evaluateLiveness", () => {
  it("is alive when the queue is idle, however stale the activity stamp", () => {
    const verdict = evaluateLiveness(
      {
        isProcessingQueue: false,
        lastQueueActivityAtMs: 0, // hours-old stamp, but nothing is processing
        queueDepth: 0,
      },
      NOW,
    );
    expect(verdict.alive).toBe(true);
  });

  it("is alive while processing within the wedge threshold", () => {
    const verdict = evaluateLiveness(
      {
        isProcessingQueue: true,
        lastQueueActivityAtMs: NOW - QUEUE_WEDGE_THRESHOLD_MILLISECONDS / 2,
        queueDepth: 3,
      },
      NOW,
    );
    expect(verdict.alive).toBe(true);
  });

  it("reports a wedge when processing stalls past the threshold", () => {
    const verdict = evaluateLiveness(
      {
        isProcessingQueue: true,
        lastQueueActivityAtMs: NOW - QUEUE_WEDGE_THRESHOLD_MILLISECONDS - 1000,
        queueDepth: 4,
      },
      NOW,
    );
    expect(verdict.alive).toBe(false);
    expect(verdict.reason).toContain("wedged");
    expect(verdict.reason).toContain("4 message(s) queued");
  });

  it("gives one reply its whole turn before calling the queue wedged", () => {
    const verdict = evaluateLiveness(
      {
        isProcessingQueue: true,
        lastQueueActivityAtMs: NOW - AGENT_STREAM_TIMEOUT_MS - 60_000,
        queueDepth: 1,
      },
      NOW,
    );
    expect(verdict.alive).toBe(true);
  });

  it("respects a custom wedge threshold", () => {
    const snapshot = {
      isProcessingQueue: true,
      lastQueueActivityAtMs: NOW - 30_000,
      queueDepth: 1,
    };
    expect(evaluateLiveness(snapshot, NOW, 60_000).alive).toBe(true);
    expect(evaluateLiveness(snapshot, NOW, 10_000).alive).toBe(false);
  });
});

describe("evaluateLiveness — Discord gateway", () => {
  // 2026-10-09: Discord closed the session with 4014 and discord.js never
  // reconnects after one; the process, its HTTP API and its jobs ran on for
  // eight hours with the reply queue idle — so the queue check stayed green.
  const idleQueue = {
    isProcessingQueue: false,
    lastQueueActivityAtMs: 0,
    queueDepth: 0,
  };

  it("is alive while the gateway is connected", () => {
    expect(
      evaluateLiveness({ ...idleQueue, gatewayDownSinceMs: null }, NOW).alive,
    ).toBe(true);
  });

  it("is alive while a disconnect is younger than the threshold (a resume, a boot)", () => {
    const verdict = evaluateLiveness(
      {
        ...idleQueue,
        gatewayDownSinceMs: NOW - GATEWAY_DOWN_THRESHOLD_MILLISECONDS / 2,
      },
      NOW,
    );
    expect(verdict.alive).toBe(true);
  });

  it("reports the gateway down past the threshold, idle queue or not", () => {
    const verdict = evaluateLiveness(
      {
        ...idleQueue,
        gatewayDownSinceMs: NOW - GATEWAY_DOWN_THRESHOLD_MILLISECONDS - 60_000,
      },
      NOW,
    );
    expect(verdict.alive).toBe(false);
    expect(verdict.reason).toBe("Discord gateway disconnected for 360s");
  });
});

describe("the database", () => {
  const healthy = {
    isProcessingQueue: false,
    lastQueueActivityAtMs: NOW,
    queueDepth: 0,
    gatewayDownSinceMs: null,
    databaseDownSinceMs: null,
  };
  const downFor = (ms: number) => ({
    ...healthy,
    databaseDownSinceMs: NOW - ms,
  });

  it("may stall for a while, and is reported once it stays away", () => {
    const threshold = DATABASE_DOWN_THRESHOLD_MILLISECONDS;
    expect(evaluateLiveness(downFor(threshold / 2), NOW).alive).toBe(true);
    const verdict = evaluateLiveness(downFor(threshold + 60_000), NOW);
    expect(verdict).toEqual({
      alive: false,
      reason: "database not answering for 360s",
    });
  });

  it("is down from the first failed heartbeat of a run to the next good one", () => {
    const driver = new EventEmitter();
    watchDatabase(driver as never);
    expect(getLivenessSnapshot().databaseDownSinceMs).toBeNull();
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    driver.emit("serverHeartbeatFailed");
    clock.mockReturnValue(NOW + 10_000);
    driver.emit("serverHeartbeatFailed");
    expect(getLivenessSnapshot().databaseDownSinceMs).toBe(NOW);
    driver.emit("serverHeartbeatSucceeded");
    expect(getLivenessSnapshot().databaseDownSinceMs).toBeNull();
    clock.mockRestore();
  });

  it("turns /health into a 503 while it, or the gateway, is away", () => {
    expect(buildHealthReport(healthy, NOW)).toMatchObject({
      httpStatus: 200,
      body: { status: "ok", databaseDownSince: null },
    });
    const databaseAway = downFor(DATABASE_DOWN_THRESHOLD_MILLISECONDS + 1);
    expect(buildHealthReport(databaseAway, NOW)).toMatchObject({
      httpStatus: 503,
      body: { databaseDownSince: expect.any(String) },
    });
    const gatewayAway = {
      ...healthy,
      gatewayDownSinceMs: NOW - GATEWAY_DOWN_THRESHOLD_MILLISECONDS - 1,
    };
    expect(buildHealthReport(gatewayAway, NOW).httpStatus).toBe(503);
  });
});

describe("buildPingRequest", () => {
  const ALIVE = { alive: true, reason: "ok" };
  const WEDGED = { alive: false, reason: "reply queue wedged: no progress" };

  it("uses GET with status=up for Uptime Kuma push URLs", () => {
    const ping = buildPingRequest(
      "http://192.168.86.2:3999/api/push/abc123",
      ALIVE,
    );
    expect(ping.method).toBe("GET");
    expect(ping.url).toBe(
      "http://192.168.86.2:3999/api/push/abc123?status=up&msg=ok",
    );
    expect(ping.body).toBeUndefined();
  });

  it("signals Kuma failures via status=down with the encoded reason", () => {
    const ping = buildPingRequest(
      "http://192.168.86.2:3999/api/push/abc123/",
      WEDGED,
    );
    expect(ping.method).toBe("GET");
    expect(ping.url).toBe(
      "http://192.168.86.2:3999/api/push/abc123?status=down&msg=reply%20queue%20wedged%3A%20no%20progress",
    );
  });

  it("uses POST to the base URL for Healthchecks-style monitors", () => {
    const ping = buildPingRequest("https://hc-ping.com/uuid-here/", ALIVE);
    expect(ping).toEqual({
      url: "https://hc-ping.com/uuid-here",
      method: "POST",
      body: "ok",
    });
  });

  it("signals Healthchecks failures via the /fail variant", () => {
    const ping = buildPingRequest("https://hc-ping.com/uuid-here", WEDGED);
    expect(ping.url).toBe("https://hc-ping.com/uuid-here/fail");
    expect(ping.method).toBe("POST");
    expect(ping.body).toContain("wedged");
  });
});
