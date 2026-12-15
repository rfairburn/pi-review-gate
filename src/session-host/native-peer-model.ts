/** Accept only a bounded model identifier, never a display name or arbitrary provider text. */
export function nativePeerModel(value: unknown): string | undefined {
  // Allow a dated provider version suffix without admitting arbitrary email addresses.
  return typeof value === "string" && value.length <= 256 && /^[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]*(?:@\d{8})?$/u.test(value)
    ? value : undefined;
}
