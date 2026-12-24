import { describe, it, expect } from "vitest";
import path from "node:path";
import { IMAGES_DIR } from "#root/jobs/scheduled/ServerIconJob.ts";
import { BASE_ICON_DIR } from "#root/jobs/scheduled/CountdownIconJob.ts";

describe("ServerIconJob", () => {
  it("reads its pictures from images/, the folder the image ships", () => {
    expect(IMAGES_DIR).toBe(path.resolve(BASE_ICON_DIR, "../april-fools"));
  });
});
