import sharp from "sharp";
import TemporalHelpers from "#root/utilities/TemporalHelpers.ts";

// ─── Types ──────────────────────────────────────────────────────

interface CountdownOverlayConfiguration {
  sourceImageBuffer: Buffer;
  countdownNumber: number;
}

// ─── SVG Generation ─────────────────────────────────────────────

/**
 * Build a single-frame SVG overlay containing the countdown number
 * centered inside a translucent dark badge. Uses the "double-text"
 * SVG technique (thick stroke underneath, clean white fill on top)
 * for maximum legibility over any background.
 */
function buildNumberOverlaySvg(
  frameWidth: number,
  frameHeight: number,
  countdownNumber: number,
): Buffer {
  const displayText = countdownNumber.toString();

  // Scale font size dynamically — shrink for 3+ digit numbers
  const smallestDimension = Math.min(frameWidth, frameHeight);
  const fontSizeMultiplier = displayText.length >= 3 ? 0.205 : 0.275;
  const fontSize = Math.round(smallestDimension * fontSizeMultiplier);
  const strokeWidth = Math.round(smallestDimension * 0.012);
  const badgeRadius = Math.round(smallestDimension * 0.15);
  const centerX = Math.round(frameWidth / 2);
  const centerY = Math.round(frameHeight * 0.3);

  return Buffer.from(`<svg width="${frameWidth}" height="${frameHeight}" xmlns="http://www.w3.org/2000/svg">
  <circle cx="${centerX}" cy="${centerY}" r="${badgeRadius}"
          fill="black" fill-opacity="0.55" />
  <text x="${centerX}" y="${centerY}"
        text-anchor="middle" dominant-baseline="central"
        font-family="Liberation Sans, Arial, Helvetica, sans-serif"
        font-size="${fontSize}" font-weight="900"
        fill="none" stroke="black" stroke-width="${strokeWidth * 2}"
        stroke-linejoin="round">
    ${displayText}
  </text>
  <text x="${centerX}" y="${centerY}"
        text-anchor="middle" dominant-baseline="central"
        font-family="Liberation Sans, Arial, Helvetica, sans-serif"
        font-size="${fontSize}" font-weight="900"
        fill="white">
    ${displayText}
  </text>
</svg>`);
}

// ─── GIF Overlay ────────────────────────────────────────────────

/**
 * Composites a countdown number onto every frame of the source image.
 *
 * Sharp loads animated GIFs as a single tall image (all frames stacked
 * vertically). The SVG overlay is sized to a single frame and tiled
 * vertically so every frame receives the same number badge.
 *
 * The output mirrors the source format — a GIF base stays GIF, a PNG
 * base stays PNG, etc.
 */
async function overlayCountdownNumber({
  sourceImageBuffer,
  countdownNumber,
}: CountdownOverlayConfiguration): Promise<Buffer> {
  const image = sharp(sourceImageBuffer, { animated: true });
  const metadata = await image.metadata();

  const frameWidth = metadata.width!;
  const frameHeight = metadata.pageHeight || metadata.height!;
  const frameCount = metadata.pages || 1;

  const svgOverlay = buildNumberOverlaySvg(
    frameWidth,
    frameHeight,
    countdownNumber,
  );

  const composited = image.composite([
    {
      input: svgOverlay,
      tile: true,
      gravity: "northwest",
    },
  ]);

  // Preserve animation metadata through the composite pipeline.
  // Sharp does not implicitly carry frame delays or loop count
  // through processing — they must be forwarded explicitly.
  const animationOutputOptions: { loop?: number; delay?: number[] } = {};
  if (frameCount > 1) {
    animationOutputOptions.loop = metadata.loop ?? 0;
    if (metadata.delay && metadata.delay.length > 0) {
      animationOutputOptions.delay = metadata.delay;
    }
  }

  switch (metadata.format) {
    case "gif":
      return composited.gif(animationOutputOptions).toBuffer();
    case "webp":
      return composited.webp(animationOutputOptions).toBuffer();
    case "jpeg":
      return composited.jpeg().toBuffer();
    case "png":
    default:
      return composited.png().toBuffer();
  }
}

// ─── Date Helpers ───────────────────────────────────────────────

/**
 * Calculate the number of calendar days remaining until the target date.
 * Returns 0 if the target date is today or in the past.
 *
 * Both ends are days in the bot's timezone, whatever zone the process runs
 * in, and are counted as dates: midnights a daylight-saving change apart
 * are not a whole number of days.
 */
function calculateDaysUntilTarget(targetDate: Date): number {
  const today = TemporalHelpers.fromMillis(Date.now()).toPlainDate();
  const target = TemporalHelpers.fromJSDate(targetDate).toPlainDate();
  return Math.max(0, today.until(target).days);
}

/**
 * Parse a YYYY-MM-DD date string into the start of that day in the bot's
 * timezone. Noon UTC falls on the same date there.
 */
function parseTargetDateString(dateString: string): Date {
  const [year, month, day] = dateString.split("-").map(Number);
  const startOfDay = TemporalHelpers.fromMillis(
    Date.UTC(year, month - 1, day, 12),
  ).startOfDay();
  return new Date(startOfDay.epochMilliseconds);
}

export {
  overlayCountdownNumber,
  calculateDaysUntilTarget,
  parseTargetDateString,
  buildNumberOverlaySvg,
};
export type { CountdownOverlayConfiguration };
