import type { ApplicationLevel } from "./application-events";

export interface LoggingSettings {
  readonly level: ApplicationLevel | "off";
  readonly fileMiB: number;
  readonly files: number;
}

export const LOGGING_LEVELS: readonly LoggingSettings["level"][] = ["off", "error", "warn", "info", "debug"];

export const DEFAULT_LOGGING: LoggingSettings = Object.freeze({ level: "info", fileMiB: 10, files: 5 });
export const LOG_ENV = {
  level: "PI_REVIEW_GATE_SESSION_HOST_LOG_LEVEL",
  fileMiB: "PI_REVIEW_GATE_SESSION_HOST_LOG_FILE_MIB",
  files: "PI_REVIEW_GATE_SESSION_HOST_LOG_FILES",
} as const;

export function validateLogging(value: unknown): LoggingSettings {
  if (value === undefined) return DEFAULT_LOGGING;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("logging must be an object");
  if (Object.keys(value).some(key => !Object.hasOwn(LOG_ENV, key))) throw new Error("logging contains an unknown property");
  const { level, fileMiB, files } = { ...DEFAULT_LOGGING, ...value };
  if (!LOGGING_LEVELS.includes(level)) throw new Error("logging.level must be off, error, warn, info or debug");
  if (!Number.isSafeInteger(fileMiB) || fileMiB <= 0 || !Number.isSafeInteger(fileMiB * 1024 * 1024)) {
    throw new Error("logging.fileMiB must be a positive whole number of MiB representable in bytes");
  }
  if (!Number.isSafeInteger(files) || files <= 0) throw new Error("logging.files must be a positive safe integer including the active file");
  return { level, fileMiB, files };
}

/** Preserve valid saved choices in the editor, never the malformed raw values. */
export function readLoggingSettings(value: unknown, overrides: Partial<LoggingSettings>): {
  draft: LoggingSettings; warning?: string;
} {
  const draft = { ...DEFAULT_LOGGING };
  const fields = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  if (fields) {
    for (const key of Object.keys(LOG_ENV) as (keyof LoggingSettings)[]) {
      if (!Object.hasOwn(fields, key)) continue;
      try { Object.assign(draft, { [key]: validateLogging({ [key]: fields[key] })[key] }); }
      catch { /* Replace this field alone for correction. */ }
    }
  }
  try {
    validateLogging(fields ? { ...fields, ...overrides } : value);
    return { draft };
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid logging settings";
    return { draft, warning: `Logging disabled: ${message}. Correct and save.` };
  }
}

/** An explicit invalid override is a startup error even when level is off. */
export function loggingOverrides(env: NodeJS.ProcessEnv): Partial<LoggingSettings> {
  const overrides: Record<string, unknown> = {};
  for (const key of Object.keys(LOG_ENV) as (keyof LoggingSettings)[]) {
    const name = LOG_ENV[key];
    const raw = env[name];
    if (raw === undefined) continue;
    overrides[key] = key === "level" ? raw : /^\d+$/.test(raw) ? Number(raw) : NaN;
    try { validateLogging(overrides); }
    catch (error) {
      const reason = error instanceof Error ? error.message.replace(`logging.${key}`, name) : `invalid ${name}`;
      throw new Error(`Session host refused: ${reason}.`);
    }
  }
  return overrides;
}
