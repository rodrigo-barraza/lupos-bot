#!/usr/bin/env node
// ============================================================
// Clean Old Highlights
// ============================================================
// Finds the cards in #highlights that could not be posted today: their
// message was deleted, is a notice, or stands in a channel that is
// age-restricted or that @everyone cannot read, or the message they quote
// does. Counts them by reason; contents, names and ids are never printed.
//
// Usage, where the bot runs:
//   node src/scripts/clean-old-highlights.ts            # count only
//   node src/scripts/clean-old-highlights.ts --apply    # remove or redraw
//
// It asks Discord about every card, one after the other: minutes, for some
// hundreds. The bot may keep running, and running this again is safe.
// ============================================================

import type {
  Fault,
  FaultCounts,
} from "#root/services/discord/HighlightCleanup.ts";
import { maintainHighlights } from "./highlightMaintenance.ts";

const { cleanHighlights } =
  await import("#root/services/discord/HighlightCleanup.ts");

const REASONS: Record<Fault, string> = {
  deleted: "deleted",
  private: "not readable for everyone",
  ageRestricted: "age-restricted",
  notice: "a notice, not what a member wrote",
};

function print(title: string, counts: FaultCounts): void {
  console.log(title);
  for (const [fault, count] of Object.entries(counts)) {
    console.log(`  ${count} ${REASONS[fault as Fault]}`);
  }
}

await maintainHighlights(async (client, options) => {
  const { cards, removed, redrawn, failed } = await cleanHighlights(
    client,
    options,
  );
  const { apply } = options;
  console.log(`${cards} card(s) looked at`);
  print(`${apply ? "Removed" : "To remove"}, for the message is`, removed);
  print(
    `${apply ? "Redrawn" : "To redraw"} without the quote, for that is`,
    redrawn,
  );
  console.log(`${failed} not settled: run this again`);
});
