/**
 * Run an event handler, awaiting it and containing any error so a rejection
 * in one handler can never become an unhandled promise rejection that kills
 * the process. Used by the onEvent* wrappers in EventListeners.ts.
 */
export async function runEventHandler(
  eventName: string,
  handler: (...args: unknown[]) => void | Promise<void>,
  ...args: unknown[]
) {
  try {
    await handler(...args);
  } catch (error: unknown) {
    console.error(
      `❌ [DiscordUtilityService:${eventName}] Unhandled error in event handler:`,
      error,
    );
  }
}
