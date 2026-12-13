import { getConfig } from "@/lib/config";
import { createHttpProvider } from "@/lib/providers/http";
import { syntheticProvider } from "@/lib/providers/synthetic";
import type { ContactProvider } from "@/lib/providers/types";

export interface ProviderSelection {
  provider: ContactProvider;
  /** Set when a real provider was requested but could not be configured. */
  configWarning?: string;
}

/**
 * Choose the contact-data provider from environment variables.
 *
 *  CONTACT_PROVIDER=synthetic (default) → synthetic demo data
 *  CONTACT_PROVIDER=http                → generic HTTP adapter; needs
 *                                         CONTACT_PROVIDER_URL and CONTACT_PROVIDER_API_KEY
 */
export function selectProvider(env: Record<string, string | undefined> = process.env): ProviderSelection {
  const mode = (env.CONTACT_PROVIDER ?? "synthetic").trim().toLowerCase();
  if (mode !== "http") return { provider: syntheticProvider };

  const url = env.CONTACT_PROVIDER_URL?.trim();
  const apiKey = env.CONTACT_PROVIDER_API_KEY?.trim();
  if (!url || !apiKey) {
    return {
      provider: syntheticProvider,
      configWarning: "CONTACT_PROVIDER=http is set but CONTACT_PROVIDER_URL or CONTACT_PROVIDER_API_KEY is missing.",
    };
  }
  try {
    const timeoutMs = getConfig(env).providerTimeoutMs;
    const hasTechnologyData = /^(1|true|yes)$/i.test(env.CONTACT_PROVIDER_HAS_TECHNOLOGIES?.trim() ?? "");
    return { provider: createHttpProvider({ url, apiKey, timeoutMs, hasTechnologyData }) };
  } catch (error) {
    return { provider: syntheticProvider, configWarning: (error as Error).message };
  }
}

export { syntheticProvider };
export type { ContactProvider, Prospect } from "@/lib/providers/types";
