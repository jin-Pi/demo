// Every setting of the subscription processing job, in one place.
//
// Only two are required: PI_MERCHANT_SECRET and PI_SUBSCRIPTION_SERVICE_ID (`yarn subscriptions:setup`
// asks for them and saves them to backend/.env). Everything else has a default that works as is.
//
//   Setting                               Default        What it does
//   PI_MERCHANT_SECRET                    (required)     secret seed (S...) of the wallet that owns the service
//   PI_SUBSCRIPTION_SERVICE_ID            (required)     the service's id on the Subscription contract
//   SUBSCRIPTION_PROCESS_EVERY_MINUTES    60             how often `yarn subscriptions:start` runs the job
//   SUBSCRIPTION_PROCESS_BATCH_SIZE       20             subscriptions per transaction
//   SUBSCRIPTION_PROCESS_MODE             submit         "submit" sends transactions, "simulate" only previews
//   SUBSCRIPTION_PROCESS_CRON             0 */12 * * *   Docker only: when PM2 runs the job (backend/docker/processes.config.js)

import dotenv from "dotenv";

dotenv.config();

export const DEFAULTS = {
  everyMinutes: 60,
  batchSize: 20,
  mode: "submit" as Mode,
};

export type Mode = "submit" | "simulate";

export type Settings = {
  merchantSecret: string;
  serviceId: string;
  batchSize: number;
  mode: Mode;
  everyMinutes: number;
};

// Overrides from the command line (they win over the environment).
export type Overrides = {
  simulate?: boolean;
  everyMinutes?: string;
};

const env = (name: string) => (process.env[name] || "").trim();

export function readSettings(overrides: Overrides = {}): Settings {
  const merchantSecret = env("PI_MERCHANT_SECRET");
  const serviceId = env("PI_SUBSCRIPTION_SERVICE_ID");

  const missing: string[] = [];
  if (!merchantSecret) missing.push("PI_MERCHANT_SECRET");
  if (!serviceId) missing.push("PI_SUBSCRIPTION_SERVICE_ID");
  if (missing.length > 0) {
    throw new Error(`Missing ${missing.join(" and ")}. Run \`yarn subscriptions:setup\` to set them.`);
  }

  const batchSize = positiveNumber("SUBSCRIPTION_PROCESS_BATCH_SIZE", env("SUBSCRIPTION_PROCESS_BATCH_SIZE"), DEFAULTS.batchSize);
  if (!Number.isInteger(batchSize)) {
    throw new Error(`SUBSCRIPTION_PROCESS_BATCH_SIZE must be a whole number, got "${batchSize}".`);
  }

  const everyMinutes =
    overrides.everyMinutes !== undefined
      ? positiveNumber("--every", overrides.everyMinutes, DEFAULTS.everyMinutes)
      : positiveNumber("SUBSCRIPTION_PROCESS_EVERY_MINUTES", env("SUBSCRIPTION_PROCESS_EVERY_MINUTES"), DEFAULTS.everyMinutes);

  const modeText = overrides.simulate ? "simulate" : env("SUBSCRIPTION_PROCESS_MODE") || DEFAULTS.mode;
  if (modeText !== "submit" && modeText !== "simulate") {
    throw new Error(`SUBSCRIPTION_PROCESS_MODE must be "submit" or "simulate", got "${modeText}".`);
  }

  return { merchantSecret, serviceId, batchSize, mode: modeText, everyMinutes };
}

function positiveNumber(name: string, text: string, fallback: number): number {
  if (!text) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a number greater than 0, got "${text}".`);
  }
  return value;
}
