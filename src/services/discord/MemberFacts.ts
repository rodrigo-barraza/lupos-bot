// ============================================================
// MemberFacts — what a person is doing, and what they may do
// ============================================================
// Said the same to the prompt and to the user profile route.
// ============================================================

import type { GuildMember, Presence } from "discord.js";

/** The words for Discord's activity types, by their number. */
const ACTIVITY_VERBS = [
  "Playing",
  "Streaming",
  "Listening to",
  "Watching",
  "Custom",
  "Competing",
];

const CUSTOM_STATUS = 4;

const MODERATION_PERMISSIONS = [
  "ManageMessages",
  "KickMembers",
  "BanMembers",
  "ManageRoles",
] as const;

/** The custom status, and what else they are doing, in words. */
export function describeActivities(presence: Presence | null | undefined) {
  const all = presence?.activities ?? [];
  const customStatus =
    all.find((activity) => activity.type === CUSTOM_STATUS)?.state || null;
  const activities = all
    .filter((activity) => activity.type !== CUSTOM_STATUS)
    .map((activity) => {
      const state = activity.state ? `: (${activity.state})` : "";
      return `${ACTIVITY_VERBS[activity.type]} ${activity.name}${state}`;
    });
  return { customStatus, activities };
}

/** The moderation permissions the member holds. */
export function moderationPermissionsOf(
  member: GuildMember | null | undefined,
) {
  return MODERATION_PERMISSIONS.filter((permission) =>
    member?.permissions?.has(permission),
  );
}

/** Whether the member is serving a timeout, whoever issued it. */
export function isTimedOut(member: GuildMember, now = Date.now()): boolean {
  return (member.communicationDisabledUntilTimestamp ?? 0) > now;
}
