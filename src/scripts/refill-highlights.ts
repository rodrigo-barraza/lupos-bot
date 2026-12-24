#!/usr/bin/env node
// ============================================================
// Refill Highlights
// ============================================================
// Finds the cards in #highlights that show nothing because Discord withheld
// the message when they were posted, and draws them again from the message
// as it can be read now. Counts only; contents and ids are never printed.
//
// Usage, where the bot runs:
//   node src/scripts/refill-highlights.ts            # count only
//   node src/scripts/refill-highlights.ts --apply    # draw them again
//
// It asks Discord about every card, one after the other: minutes, for some
// hundreds. The bot may keep running, and running this again is safe.
// ============================================================

import { maintainHighlights } from "./highlightMaintenance.ts";

const { refillHighlights } =
  await import("#root/services/discord/HighlightRefill.ts");

await maintainHighlights(async (client, options) => {
  const { cards, blank, refilled, failed } = await refillHighlights(
    client,
    options,
  );
  console.log(`${cards} card(s) looked at, ${blank} blank`);
  console.log(
    `${refilled} ${options.apply ? "drawn again" : "to draw again"}; the rest have nothing that may be shown`,
  );
  console.log(`${failed} not settled: run this again`);
});
