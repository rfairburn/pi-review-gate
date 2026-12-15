/** Accept only a bounded model identifier, never a display name or arbitrary provider text. */
export function nativePeerModel(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]{0,255}$/u.test(value)
    ? value : undefined;
}
