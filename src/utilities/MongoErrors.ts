const DUPLICATE_KEY_ERROR = 11000;

/** Whether a write or an index build ran into a unique index. */
export function isDuplicateKeyError(error: unknown): boolean {
  return (error as { code?: number } | null)?.code === DUPLICATE_KEY_ERROR;
}
