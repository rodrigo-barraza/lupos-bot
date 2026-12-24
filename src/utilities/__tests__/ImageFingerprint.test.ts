// ============================================================
// ImageFingerprint.test.ts — Unit Tests
// ============================================================
// Over the two icons the countdown really goes on: Discord's copy of a
// badge is still that badge, and nothing else is.
// ============================================================

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import sharp from "sharp";
import { overlayCountdownNumber } from "#root/utilities/CountdownIconOverlay.ts";
import {
  fingerprintOf,
  isSamePicture,
} from "#root/utilities/ImageFingerprint.ts";

const iconFile = (name: string) =>
  fs.readFileSync(
    new URL(`../../../images/countdown/${name}`, import.meta.url),
  );
const ICONS = {
  animated: iconFile("base-icon.gif"),
  still: iconFile("clock-crew-base-icon.png"),
};
const badge = (sourceImageBuffer: Buffer, countdownNumber: number) =>
  overlayCountdownNumber({ sourceImageBuffer, countdownNumber });

async function areSame(left: Buffer, right: Buffer) {
  return isSamePicture(await fingerprintOf(left), await fingerprintOf(right));
}

describe.each(Object.entries(ICONS))("isSamePicture, %s icon", (name, icon) => {
  it("knows a badge that was encoded anew, at another size", async () => {
    const one = await badge(icon, 1);
    const small = () => sharp(one, { animated: true }).resize(128);
    const copies = {
      gif: await small().gif({ colours: 64 }).toBuffer(),
      webp: await small().webp({ quality: 50 }).toBuffer(),
      png: await sharp(one).resize(1024).png().toBuffer(),
      jpeg: await sharp(one).flatten().jpeg({ quality: 50 }).toBuffer(),
    };
    for (const [format, copy] of Object.entries(copies)) {
      expect(await areSame(one, copy), format).toBe(true);
    }
  });

  it("tells a badge from the next number, its base icon and another icon", async () => {
    const one = await badge(icon, 1);
    const other = name === "still" ? ICONS.animated : ICONS.still;
    expect(await areSame(one, await badge(icon, 2))).toBe(false);
    expect(await areSame(one, icon)).toBe(false);
    expect(await areSame(one, other)).toBe(false);
    expect(await areSame(one, await badge(other, 1))).toBe(false);
  });
});
