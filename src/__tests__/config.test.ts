import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import config, { validateConfig } from "../config.ts";

/** A minimally-valid config to mutate per test. */
function validBaseConfig(): typeof config {
  return {
    ...config,
    LUPOS_TOKEN: "test-token",
    DATABASE_URL: "mongodb://localhost:27017/lupos",
    SERVER_PORT: "1337",
  };
}

describe("the servers where looks are noticed", () => {
  const noticedWith = async (value: string | undefined) => {
    vi.resetModules();
    vi.stubEnv("GUILD_ID_PRIMARY", "7");
    vi.stubEnv("GUILD_IDS_LOOKS_NOTICED", value);
    const { default: read } = await import("../config.ts");
    return read.GUILD_IDS_LOOKS_NOTICED;
  };
  afterEach(() => vi.unstubAllEnvs());

  it("are the primary one, those named, or none for an empty list", async () => {
    expect(await noticedWith(undefined)).toEqual(["7"]);
    expect(await noticedWith("8, 9")).toEqual(["8", "9"]);
    expect(await noticedWith("")).toEqual([]);
  });
});

describe("validateConfig", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes with all required vars present", () => {
    expect(() => validateConfig(validBaseConfig())).not.toThrow();
  });

  it("throws naming LUPOS_TOKEN when it is missing", () => {
    const cfg = { ...validBaseConfig(), LUPOS_TOKEN: undefined };
    expect(() => validateConfig(cfg)).toThrow(/LUPOS_TOKEN/);
  });

  it("throws naming MONGO_URI when DATABASE_URL is missing", () => {
    const cfg = { ...validBaseConfig(), DATABASE_URL: undefined };
    expect(() => validateConfig(cfg)).toThrow(/MONGO_URI/);
  });

  it("throws naming LUPOS_BOT_PORT when SERVER_PORT is missing", () => {
    const cfg = { ...validBaseConfig(), SERVER_PORT: undefined };
    expect(() => validateConfig(cfg)).toThrow(/LUPOS_BOT_PORT/);
  });

  it("names every missing var in a single error", () => {
    const cfg = {
      ...validBaseConfig(),
      LUPOS_TOKEN: undefined,
      DATABASE_URL: undefined,
    };
    expect(() => validateConfig(cfg)).toThrow(/LUPOS_TOKEN.*MONGO_URI/);
  });

  it("throws when SERVER_PORT does not parse to a number", () => {
    const cfg = { ...validBaseConfig(), SERVER_PORT: "not-a-port" };
    expect(() => validateConfig(cfg)).toThrow(/LUPOS_BOT_PORT.*number/);
  });

  it("logs a notice (not an error) when optional MinIO vars are absent", () => {
    const cfg = {
      ...validBaseConfig(),
      MINIO_ENDPOINT: undefined,
      MINIO_ACCESS_KEY: undefined,
      MINIO_SECRET_KEY: undefined,
      MINIO_BUCKET_NAME: undefined,
    };
    expect(() => validateConfig(cfg)).not.toThrow();
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("MINIO_"));
  });

  it("logs a notice when PRISM_SERVICE_URL is absent", () => {
    const cfg = { ...validBaseConfig(), PRISM_API_URL: undefined };
    expect(() => validateConfig(cfg)).not.toThrow();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("PRISM_SERVICE_URL"),
    );
  });

  it("logs a notice when Prism is configured without its service secret", () => {
    const cfg = {
      ...validBaseConfig(),
      PRISM_API_URL: "http://prism.test",
      PRISM_SERVICE_API_SECRET: undefined,
    };
    expect(() => validateConfig(cfg)).not.toThrow();
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("PRISM_SERVICE_API_SECRET"),
    );
  });

  it("says nothing about the secret when it is set", () => {
    const cfg = {
      ...validBaseConfig(),
      PRISM_API_URL: "http://prism.test",
      PRISM_SERVICE_API_SECRET: "test-secret",
    };
    validateConfig(cfg);
    expect(console.log).not.toHaveBeenCalledWith(
      expect.stringContaining("PRISM_SERVICE_API_SECRET"),
    );
  });
});
