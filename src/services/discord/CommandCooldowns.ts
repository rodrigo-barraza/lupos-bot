// ============================================================
// CommandCooldowns — how long a member waits to run a command again
// ============================================================
// The wait starts before the command runs, so a double click cannot run
// it twice. A command that then did nothing for the member gives it back.
// ============================================================

import BoundedMap from "#root/utilities/BoundedMap.ts";

interface CommandUse {
  commandName: string;
  user: { id: string };
}

/** When the member may run the command again (ms), by command and member. */
const readyAt = new BoundedMap<string, number>(5000, 60 * 60 * 1000);

const keyOf = ({ commandName, user }: CommandUse) =>
  `${commandName}:${user.id}`;

/**
 * Start the wait. While an earlier one still runs, nothing changes and the
 * time it ends (ms) comes back; null means the command may run.
 */
export function startCooldown(use: CommandUse, seconds: number): number | null {
  const key = keyOf(use);
  const now = Date.now();
  const readyMs = readyAt.get(key) ?? 0;
  if (readyMs > now) return readyMs;
  readyAt.set(key, now + seconds * 1000);
  return null;
}

/** The command did nothing: the member may try again at once. */
export function giveBackCooldown(use: CommandUse): void {
  readyAt.delete(keyOf(use));
}
