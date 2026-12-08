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

const workerName = process.env.WORKER_NAME || "agy-linear-bridge";
const d1DatabaseName = process.env.D1_DATABASE_NAME || "agy-linear-bridge-db";

if (
  workerName !== "agy-linear-bridge" &&
  !process.env.D1_DATABASE_NAME &&
  !process.env.D1_DATABASE_ID
) {
  throw new Error(
    `Non-default WORKER_NAME="${workerName}" requires explicit D1_DATABASE_NAME or D1_DATABASE_ID to prevent sharing production "agy-linear-bridge-db".`
  );
}

export default defineConfig({
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID || undefined,
  worker: {
    name: workerName,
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
        name: d1DatabaseName,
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
      ...(process.env.LINEAR_KNOWN_APP_USER_IDS
        ? { LINEAR_KNOWN_APP_USER_IDS: bindings.text(process.env.LINEAR_KNOWN_APP_USER_IDS) }
        : {}),
      ...(process.env.MAC_LINEAR_OAUTH_SCOPES
        ? { MAC_LINEAR_OAUTH_SCOPES: bindings.text(process.env.MAC_LINEAR_OAUTH_SCOPES) }
        : {}),
      ...(process.env.CLAUDE_LINEAR_OAUTH_SCOPES
        ? { CLAUDE_LINEAR_OAUTH_SCOPES: bindings.text(process.env.CLAUDE_LINEAR_OAUTH_SCOPES) }
        : {}),
      CLAUDE_ROUTINE_BETA_HEADER: bindings.text(
        process.env.CLAUDE_ROUTINE_BETA_HEADER || "experimental-cc-routine-2026-04-01"
      ),
      ...(process.env.CLAUDE_ROUTINE_ID
        ? { CLAUDE_ROUTINE_ID: bindings.text(process.env.CLAUDE_ROUTINE_ID) }
        : {}),
      ...(process.env.ANTHROPIC_API_BASE_URL
        ? { ANTHROPIC_API_BASE_URL: bindings.text(process.env.ANTHROPIC_API_BASE_URL) }
        : {}),
      GITHUB_CI_AUTO_FIX: bindings.text(process.env.GITHUB_CI_AUTO_FIX || "true"),
      GITHUB_REVIEW_AUTO_RESUME: bindings.text(process.env.GITHUB_REVIEW_AUTO_RESUME || "true"),
      GITHUB_MAX_CI_FIX_ROUNDS: bindings.text(process.env.GITHUB_MAX_CI_FIX_ROUNDS || "3"),
      GITHUB_MAX_REVIEW_ROUNDS: bindings.text(process.env.GITHUB_MAX_REVIEW_ROUNDS || "3"),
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
