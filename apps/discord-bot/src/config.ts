import { resolve } from "node:path";

export type DiscordBotConfig = {
  token: string;
  applicationId: string;
  guildId: string;
  allowedUserIds: Set<string>;
  controlPlaneBaseUrl: string;
  statePath: string;
  pollIntervalMs: number;
};

export function loadConfig(): DiscordBotConfig {
  return {
    token: requiredEnv("DISCORD_BOT_TOKEN"),
    applicationId: requiredEnv("DISCORD_APPLICATION_ID"),
    guildId: requiredEnv("DISCORD_GUILD_ID"),
    allowedUserIds: parseRequiredIdListEnv("DISCORD_ALLOWED_USER_IDS"),
    controlPlaneBaseUrl: normalizeBaseUrl(
      process.env.CODEX_BRIDGE_CONTROL_PLANE_URL ?? "http://127.0.0.1:8787",
    ),
    statePath: resolve(
      process.env.CODEX_BRIDGE_DISCORD_STATE_PATH ?? ".tmp/codex-bridge/discord-bot-state.json",
    ),
    pollIntervalMs: parsePositiveInteger(
      process.env.CODEX_BRIDGE_DISCORD_POLL_INTERVAL_MS,
      4000,
      "CODEX_BRIDGE_DISCORD_POLL_INTERVAL_MS",
    ),
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function normalizeBaseUrl(value: string): string {
  return value.endsWith("/") ? value : `${value}/`;
}

function parseRequiredIdListEnv(name: string): Set<string> {
  const value = requiredEnv(name);
  const ids = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (ids.length === 0) {
    throw new Error(`Expected ${name} to contain at least one Discord user id`);
  }

  return new Set(ids);
}

function parsePositiveInteger(value: string | undefined, defaultValue: number, name: string): number {
  if (!value) {
    return defaultValue;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Expected ${name} to be a positive integer`);
  }

  return parsed;
}
