const MANAGED_NOTICE = "[pi-review-managed-notification]";

/** Tag one managed notification at the native delivery edge; the content itself is unchanged. */
export function formatManagedPrompt(content: string): string {
  return `${MANAGED_NOTICE}\n${content}`;
}

/**
 * Native providers can report managed notifications through UserPromptSubmit.
 * The reserved first line can only reduce authority. It never authenticates a sender.
 */
export function isManagedPrompt(prompt: string | undefined): boolean {
  return prompt?.startsWith(`${MANAGED_NOTICE}\n`) === true;
}
