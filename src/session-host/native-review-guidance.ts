import { isManagedPrompt } from "./native-managed-prompt";
import { isSessionPeerPrompt } from "./session-peer";

/** A provider can submit notifications through the same route as a person.
 * Reserved headers can only withhold authority, never authenticate a sender. */
export function isUserGuidance<T extends { backend: "codex" | "claude"; prompt?: string }>(request: T): request is T & { prompt: string } {
  const prompt = request.prompt?.trimStart();
  return !!prompt && !isSessionPeerPrompt(prompt) && !isManagedPrompt(prompt)
    && !(request.backend === "claude" && prompt.startsWith("<task-notification>"));
}
