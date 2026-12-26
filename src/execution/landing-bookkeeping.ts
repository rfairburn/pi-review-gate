export const LANDING_SAVE_WARNING = "WARNING: Changes landed, but saving the";

/** Only a confirmed landing makes later publication failures non-fatal. */
export function landingSaveWarning(record: string, error: unknown): string {
  return `${LANDING_SAVE_WARNING} ${record} failed: ${error instanceof Error ? error.message : String(error)}`;
}
