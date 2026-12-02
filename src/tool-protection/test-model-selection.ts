import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { ActiveReviewerSelection, ThinkingLevel } from "../config";
import { piAgentDir } from "../config-path";
import { isRecord } from "../record-guard";
import { scopedModelChoices } from "../settings/models";
import { resolvePiModel, type ProtectionAuditorPiModel, type ProtectionAuditorPiModelRegistry } from "./runner";

type PiSelection = Extract<ActiveReviewerSelection, { source: "pi" }>;
type ReadOnlySettingsStorage = {
  withLock(scope: string, read: (current: string | undefined) => string | undefined): void;
};
type CatalogEligibility = { getAvailable(): Promise<ReturnType<ProtectionAuditorPiModelRegistry["getAll"]>> };

const MAX_GLOBAL_SETTINGS_BYTES = 4 * 1024 * 1024;
const SCOPE_HINT = "Use /scoped-models in Pi to save a scope in the active agent profile.";

/** A true byte bound on the opened file, even if it grows while being read. */
function readBoundedSettings(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_GLOBAL_SETTINGS_BYTES) throw new Error("Not a bounded settings file");
    const buffer = Buffer.alloc(stats.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== stats.size) throw new Error("Settings file changed during read");
    return buffer.toString("utf8", 0, offset);
  } finally {
    closeSync(fd);
  }
}

/** Available only for --model. No file-backed manager, project layer, or auth queries. */
export function readTesterModelScope(sdk: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  const resolveScope = sdk.resolveModelScopeWithDiagnostics;
  if (typeof resolveScope !== "function") {
    throw new Error("The installed Pi SDK does not expose resolveModelScopeWithDiagnostics for --model.");
  }
  const SettingsManager = sdk.SettingsManager;
  const fromStorage = (isRecord(SettingsManager) || typeof SettingsManager === "function")
    ? (SettingsManager as { fromStorage?: unknown }).fromStorage : undefined;
  if (typeof fromStorage !== "function") {
    throw new Error("The installed Pi SDK does not expose SettingsManager.fromStorage for --model.");
  }
  const path = join(piAgentDir(env), "settings.json");
  const storage: ReadOnlySettingsStorage = {
    withLock(scope, read) {
      const current = scope === "global" ? readBoundedSettings(path) : undefined;
      if (read(current) !== undefined) throw new Error("Tester settings storage is read-only");
    },
  };
  let settings: unknown;
  try {
    settings = (fromStorage as (storage: ReadOnlySettingsStorage, options: { projectTrusted: false }) => unknown)
      .call(SettingsManager, storage, { projectTrusted: false });
  } catch {
    throw new Error(`Pi global settings could not be loaded for --model. ${SCOPE_HINT}`);
  }
  if (!isRecord(settings) || typeof settings.getEnabledModels !== "function" || typeof settings.drainErrors !== "function") {
    throw new Error("The installed Pi SDK SettingsManager lacks getEnabledModels or drainErrors for --model.");
  }
  const errors: unknown = settings.drainErrors();
  if (!Array.isArray(errors) || errors.length > 0) {
    throw new Error(`Pi global settings could not be loaded for --model. ${SCOPE_HINT}`);
  }
  const enabled: unknown = settings.getEnabledModels();
  if (enabled !== undefined && !Array.isArray(enabled)) {
    throw new Error(`Pi global enabledModels is not a list. ${SCOPE_HINT}`);
  }
  const patterns = (enabled ?? []).filter((value): value is string => typeof value === "string");
  if (patterns.length === 0) throw new Error(`No models are scoped in saved Pi global enabledModels. ${SCOPE_HINT}`);

  return async (registry: ProtectionAuditorPiModelRegistry): Promise<unknown[]> => {
    // Use the request registry's catalog (not its authenticated availability).
    const eligibility: CatalogEligibility = {
      getAvailable: async () => registry.getAll().filter((model) => {
        const type = (model as { type?: unknown }).type;
        return type === undefined || type === "chat";
      }),
    };
    let result: unknown;
    try {
      result = await (resolveScope as (patterns: string[], eligibility: CatalogEligibility) => unknown)(patterns, eligibility);
    } catch {
      throw new Error(`Pi could not resolve saved global enabledModels against the local model catalog. ${SCOPE_HINT}`);
    }
    if (!isRecord(result) || !Array.isArray(result.scopedModels)) {
      throw new Error("The installed Pi SDK returned a malformed model scope for --model.");
    }
    return result.scopedModels;
  };
}

/** Match the full catalog spelling without guessing where the provider ends. */
function exactTesterModel(registry: ProtectionAuditorPiModelRegistry, selector: string): ProtectionAuditorPiModel {
  let match: ProtectionAuditorPiModel | undefined;
  for (const model of registry.getAll()) {
    if (`${model.provider}/${model.id}` !== selector) continue;
    if (match && (match.provider !== model.provider || match.id !== model.id)) {
      throw new Error(`--model ${JSON.stringify(selector)} names more than one provider/model pair. Choose an unambiguous scoped model.`);
    }
    match ??= model;
  }
  if (match === undefined) {
    throw new Error(`Pi auditor model was not found for exact --model ${JSON.stringify(selector)}. No other model was chosen.`);
  }
  return match;
}

export async function resolveTesterSelection(
  registry: ProtectionAuditorPiModelRegistry,
  saved: PiSelection | undefined,
  modelOverride: string | undefined,
  thinkingOverride: ThinkingLevel | undefined,
  readScope: ReturnType<typeof readTesterModelScope> | undefined,
): Promise<{ selection: PiSelection; model: ProtectionAuditorPiModel }> {
  const model = modelOverride ?? saved?.model;
  if (model === undefined) throw new Error("--thinking requires a saved Pi auditor or a scoped --model.");

  const resolved = modelOverride === undefined
    ? resolvePiModel(registry, model)
    : { model: exactTesterModel(registry, modelOverride) };
  if ("error" in resolved) throw new Error(resolved.error);
  let pinnedThinkingLevel: unknown;
  if (modelOverride !== undefined) {
    // Scope authorizes the exact catalog pair, not the selector's spelling.
    if (!readScope) throw new Error("--model requires the saved Pi global model scope.");
    const entries = await readScope(registry);
    const entry = entries.find((row) => isRecord(row) && isRecord(row.model)
      && row.model.provider === resolved.model.provider && row.model.id === resolved.model.id);
    if (!isRecord(entry)) {
      throw new Error(`Model ${JSON.stringify(model)} is not in the saved Pi global scope. ${SCOPE_HINT}`);
    }
    pinnedThinkingLevel = entry.thinkingLevel;
  }
  const requested = thinkingOverride ?? pinnedThinkingLevel ?? saved?.thinkingLevel ?? "high";
  const supported = scopedModelChoices({ scopedModels: [{ model: resolved.model }] })?.[0]?.supportedThinkingLevels ?? [];
  const thinkingLevel = supported.find((level) => level === requested);
  if (thinkingLevel === undefined) {
    const label = typeof requested === "string" ? JSON.stringify(requested) : "returned by Pi";
    throw new Error(`Model ${JSON.stringify(model)} does not support thinking level ${label}. Use --thinking with a supported level: ${supported.join(", ") || "none"}.`);
  }
  return { selection: { source: "pi", model, thinkingLevel }, model: resolved.model };
}
