/**
 * Central, validated runtime configuration.
 *
 * Every numeric setting is parsed the same way:
 *  - missing or blank  → default (blank lines in a copied .env.example are common)
 *  - a finite integer within [min, max] → used as is, INCLUDING 0 where allowed
 *  - anything else     → default, plus a warning that is logged and shown on /api/status
 *
 * Config is read per request (cheap), so tests and deployments can change env
 * without a module reload.
 */

export const DEFAULT_MODEL = "claude-opus-5-5";

type Env = Record<string, string | undefined>;

export interface IntSpec {
  default: number;
  min: number;
  max: number;
}

export function parseIntSetting(env: Env, name: string, spec: IntSpec, warnings: string[]): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return spec.default;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    warnings.push(`${name}="${trimmed.slice(0, 20)}" is not an integer; using ${spec.default}.`);
    return spec.default;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < spec.min || value > spec.max) {
    warnings.push(`${name}=${trimmed} is outside ${spec.min}–${spec.max}; using ${spec.default}.`);
    return spec.default;
  }
  return value;
}

function parseString(env: Env, name: string, fallback: string): string {
  const v = env[name]?.trim();
  return v ? v : fallback;
}

function parseBool(env: Env, name: string): boolean {
  return ["1", "true", "yes", "on"].includes((env[name] ?? "").trim().toLowerCase());
}

export const SETTINGS = {
  FREE_REVEAL_LIMIT: { default: 10, min: 0, max: 100 },
  SEARCH_CANDIDATE_LIMIT: { default: 40, min: 1, max: 100 },
  SEARCH_RATE_LIMIT_PER_MINUTE: { default: 10, min: 1, max: 1000 },
  EVENTS_RATE_LIMIT_PER_MINUTE: { default: 120, min: 1, max: 10_000 },
  CONTACT_PROVIDER_TIMEOUT_MS: { default: 8_000, min: 500, max: 60_000 },
  LLM_TIMEOUT_MS: { default: 15_000, min: 1_000, max: 60_000 },
  SEARCH_DEADLINE_MS: { default: 25_000, min: 2_000, max: 90_000 },
} as const satisfies Record<string, IntSpec>;

export interface AppConfig {
  anthropicModel: string;
  freeRevealLimit: number;
  candidateLimit: number;
  searchRateLimitPerMinute: number;
  eventsRateLimitPerMinute: number;
  providerTimeoutMs: number;
  llmTimeoutMs: number;
  searchDeadlineMs: number;
  upgradeUrl: string | null;
  metricsToken: string | null;
  isProduction: boolean;
  /** Trust X-Forwarded-For / X-Real-IP for per-client rate limits (set on platforms that overwrite them). */
  trustProxyHeaders: boolean;
  warnings: string[];
}

export function getConfig(env: Env = process.env): AppConfig {
  const warnings: string[] = [];
  const int = (name: keyof typeof SETTINGS) => parseIntSetting(env, name, SETTINGS[name], warnings);

  const llmTimeoutMs = int("LLM_TIMEOUT_MS");
  const providerTimeoutMs = int("CONTACT_PROVIDER_TIMEOUT_MS");
  const searchDeadlineMs = int("SEARCH_DEADLINE_MS");
  if (llmTimeoutMs + providerTimeoutMs > searchDeadlineMs) {
    warnings.push(
      `LLM_TIMEOUT_MS + CONTACT_PROVIDER_TIMEOUT_MS exceeds SEARCH_DEADLINE_MS; the overall deadline (${searchDeadlineMs} ms) still applies.`,
    );
  }

  const upgradeUrlRaw = env.UPGRADE_URL?.trim() ?? "";
  let upgradeUrl: string | null = null;
  if (upgradeUrlRaw) {
    try {
      const u = new URL(upgradeUrlRaw);
      if (u.protocol === "https:") upgradeUrl = u.toString();
      else warnings.push("UPGRADE_URL must use https; the upgrade button will not link out.");
    } catch {
      warnings.push("UPGRADE_URL is not a valid URL; the upgrade button will not link out.");
    }
  }

  return {
    anthropicModel: parseString(env, "ANTHROPIC_MODEL", DEFAULT_MODEL),
    freeRevealLimit: int("FREE_REVEAL_LIMIT"),
    candidateLimit: int("SEARCH_CANDIDATE_LIMIT"),
    searchRateLimitPerMinute: int("SEARCH_RATE_LIMIT_PER_MINUTE"),
    eventsRateLimitPerMinute: int("EVENTS_RATE_LIMIT_PER_MINUTE"),
    providerTimeoutMs,
    llmTimeoutMs,
    searchDeadlineMs,
    upgradeUrl,
    metricsToken: env.METRICS_TOKEN?.trim() || null,
    isProduction: env.NODE_ENV === "production",
    trustProxyHeaders: parseBool(env, "TRUST_PROXY_HEADERS") || Boolean(env.VERCEL?.trim()),
    warnings,
  };
}
