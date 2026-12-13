import { connection } from "next/server";
import { getConfig } from "@/lib/config";
import { NO_STORE } from "@/lib/http";
import { isLlmConfigured } from "@/lib/icp/llm";
import { selectProvider } from "@/lib/providers";

/** Non-secret runtime configuration, so the UI can label data sources before a search. */
export async function GET() {
  await connection();
  const config = getConfig();
  const { provider, configWarning } = selectProvider();
  for (const w of config.warnings) console.warn(JSON.stringify({ level: "warn", msg: "config_warning", warning: w }));
  return Response.json(
    {
      llmConfigured: isLlmConfigured(),
      provider: { id: provider.id, label: provider.label, isSynthetic: provider.isSynthetic },
      providerWarning: configWarning ?? null,
      configWarnings: config.warnings,
      freeRevealLimit: config.freeRevealLimit,
      // Metrics are readable from the browser only in development without a token.
      metricsInPage: !config.isProduction && !config.metricsToken,
      // The upgrade link is only offered next to live data.
      upgradeUrl: provider.isSynthetic ? null : config.upgradeUrl,
    },
    { headers: NO_STORE },
  );
}
