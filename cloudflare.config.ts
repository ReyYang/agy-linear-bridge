import { bindings, defineConfig } from "cf/config";
import { parseObservabilitySampleRate } from "./src/config.mjs";

const customDomains = (process.env.WORKER_CUSTOM_DOMAIN || "")
  .split(",")
  .map((domain) => domain.trim())
  .filter(Boolean);

const observabilityLogsSampleRate = parseObservabilitySampleRate(
  process.env.OBSERVABILITY_LOGS_SAMPLE_RATE,
  0.2
);

export default defineConfig({
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID || undefined,
  worker: {
    name: process.env.WORKER_NAME || "agy-linear-bridge",
    entrypoint: "./src/edge/worker.mjs",
    compatibilityDate: "2026-11-17",
    compatibilityFlags: ["nodejs_compat"],
    domains: customDomains.length > 0 ? customDomains : undefined,
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: observabilityLogsSampleRate,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.1,
      },
    },
    env: {
      DB: bindings.d1({
        name: process.env.D1_DATABASE_NAME || "agy-linear-bridge-db",
        ...(process.env.D1_DATABASE_ID ? { id: process.env.D1_DATABASE_ID } : {}),
      }),
      PUBLIC_BASE_URL: bindings.text(process.env.PUBLIC_BASE_URL || ""),
      LINEAR_OAUTH_SCOPES: bindings.text(
        process.env.LINEAR_OAUTH_SCOPES || "read,write,app:assignable,app:mentionable"
      ),
      LINEAR_AUTH_MODE: bindings.text(process.env.LINEAR_AUTH_MODE || "oauth"),
      LINEAR_AUTO_UPDATE_STATE: bindings.text(
        process.env.LINEAR_AUTO_UPDATE_STATE || "true"
      ),
      LINEAR_START_STATE: bindings.text(process.env.LINEAR_START_STATE || "In Progress"),
      LINEAR_COMPLETE_STATE: bindings.text(process.env.LINEAR_COMPLETE_STATE || "In Review"),
      LINEAR_MERGED_STATE: bindings.text(process.env.LINEAR_MERGED_STATE || "Done"),
      CLAUDE_ROUTINE_BETA_HEADER: bindings.text(
        process.env.CLAUDE_ROUTINE_BETA_HEADER || "experimental-cc-routine-2026-04-01"
      ),
      GITHUB_CI_AUTO_FIX: bindings.text(process.env.GITHUB_CI_AUTO_FIX || "true"),
      GITHUB_REVIEW_AUTO_RESUME: bindings.text(process.env.GITHUB_REVIEW_AUTO_RESUME || "true"),
      GITHUB_MAX_CI_FIX_ROUNDS: bindings.text(process.env.GITHUB_MAX_CI_FIX_ROUNDS || "3"),
      GITHUB_IGNORED_ACTORS: bindings.text(process.env.GITHUB_IGNORED_ACTORS || ""),
      GITHUB_ALLOWED_BOT_ACTORS: bindings.text(process.env.GITHUB_ALLOWED_BOT_ACTORS || ""),
      LINEAR_CLIENT_ID: bindings.secret(),
      LINEAR_CLIENT_SECRET: bindings.secret(),
      LINEAR_WEBHOOK_SECRET: bindings.secret(),
      RUNNER_SHARED_SECRET: bindings.secret(),
      GITHUB_WEBHOOK_SECRET: bindings.secret(),
      ...(process.env.ENABLE_MAC_APP_SECRETS === "true" || process.env.MAC_LINEAR_CLIENT_ID
        ? {
            MAC_LINEAR_CLIENT_ID: bindings.secret(),
            MAC_LINEAR_CLIENT_SECRET: bindings.secret(),
            MAC_LINEAR_WEBHOOK_SECRET: bindings.secret(),
          }
        : {}),
      ...(process.env.ENABLE_CLAUDE_APP_SECRETS === "true" || process.env.CLAUDE_LINEAR_CLIENT_ID
        ? {
            CLAUDE_LINEAR_CLIENT_ID: bindings.secret(),
            CLAUDE_LINEAR_CLIENT_SECRET: bindings.secret(),
            CLAUDE_LINEAR_WEBHOOK_SECRET: bindings.secret(),
          }
        : {}),
      ...(process.env.ENABLE_CLAUDE_ROUTINE_SECRETS === "true" ||
      process.env.CLAUDE_ROUTINE_FIRE_URL ||
      process.env.CLAUDE_ROUTINE_TOKEN
        ? {
            CLAUDE_ROUTINE_FIRE_URL: bindings.secret(),
            CLAUDE_ROUTINE_TOKEN: bindings.secret(),
          }
        : {}),
      ...(process.env.PM_WEBHOOK_URL
        ? { PM_WEBHOOK_URL: bindings.text(process.env.PM_WEBHOOK_URL) }
        : {}),
      ...(process.env.PM_WEBHOOK_SECRET
        ? { PM_WEBHOOK_SECRET: bindings.secret() }
        : {}),
      ...(process.env.PM_WEBHOOK_ROUTES
        ? { PM_WEBHOOK_ROUTES: bindings.secret() }
        : {}),
    },
  },
});
