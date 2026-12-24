// ============================================================
// ImageFingerprint — is this the same picture, stored again?
// ============================================================
// Discord re-encodes what is uploaded to it, so its copy never has the
// bytes, or the hash, of the original. A small greyscale of both still
// shows whether they are one picture.
// ============================================================

import sharp from "sharp";

const GRID = 32;

/**
 * How far apart (of 255) the cell that differs most may be. A countdown
 * badge as WebP, JPEG or GIF, from 64 to 1024 pixels wide, stays within 36
 * of itself; the next number, or the icon without a badge, is 127 or more
 * away. An average over all cells cannot tell those apart: a digit covers
 * too few of them.
 */
const SAME_PICTURE_MAX = 80;

/** The first frame as 32×32 shades of grey, in base64. */
export async function fingerprintOf(picture: Buffer): Promise<string> {
  const shades = await sharp(picture)
    .flatten({ background: "black" })
    // The decoder's own quick shrinking skips pixels, a format at a time.
    .resize(GRID, GRID, { fit: "fill", fastShrinkOnLoad: false })
    .greyscale()
    .raw()
    .toBuffer();
  return shades.toString("base64");
}

export function isSamePicture(left: string, right: string): boolean {
  const others = Buffer.from(right, "base64");
  return Buffer.from(left, "base64").every(
    (shade, cell) => Math.abs(shade - others[cell]) <= SAME_PICTURE_MAX,
  );
}
