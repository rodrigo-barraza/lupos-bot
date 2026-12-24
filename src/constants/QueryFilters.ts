/**
 * QueryFilters — Reusable MongoDB query filter fragments.
 *
 * Centralises shared filter predicates so every Messages-collection
 * consumer excludes soft-deleted documents consistently.
 */

/**
 * Standard filter to exclude soft-deleted documents.
 * Spread into any MongoDB `find()`, `aggregate $match`, or
 * `countDocuments()` query against the Messages collection:
 *
 *   collection.find({ guildId, ...EXCLUDE_SOFT_DELETED })
 */
export const EXCLUDE_SOFT_DELETED = Object.freeze({ isDeleted: { $ne: true } });

/**
 * What counts as a message in a statistic: not deleted, and not a notice
 * Discord wrote in a member's name ("X joined", "X pinned a message").
 */
export const COUNTED_MESSAGES = Object.freeze({
  ...EXCLUDE_SOFT_DELETED,
  system: { $ne: true },
});

/**
 * Written by a person, not a bot. Spelled exactly like the filter of the
 * partial `*_nonbot_partial` indexes: MongoDB does not use those for
 * `{ $ne: true }`, though it selects the same documents.
 */
export const WRITTEN_BY_PEOPLE = Object.freeze({
  "author.bot": { $in: [false, null] },
});
