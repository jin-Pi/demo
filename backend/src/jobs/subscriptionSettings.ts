// Every setting of the subscription processing job, in one place.
//
// Only two are required: PI_MERCHANT_SECRET and PI_SUBSCRIPTION_SERVICE_ID (`yarn subscriptions:setup`
// asks for them and saves them to backend/.subscriptions/settings.env). Everything else has a default that works as is.
//
//   Setting                               Default        What it does
//   PI_MERCHANT_SECRET                    (required)     secret seed (S...) of the wallet that owns the service
//   PI_SUBSCRIPTION_SERVICE_ID            (required)     the service's id on the Subscription contract
//   SUBSCRIPTION_PROCESS_EVERY_MINUTES    60             minutes between runs (`yarn subscriptions:start`, and Docker)
//   SUBSCRIPTION_PROCESS_BATCH_SIZE       20             subscriptions per transaction
//   SUBSCRIPTION_PROCESS_MODE             submit         "submit" sends transactions, "simulate" only previews
//                                                        (docker-compose.yml defaults it to "simulate")

import dotenv from "dotenv";
import path from "path";

const BACKEND = path.resolve(__dirname, "../..");

// The folder and file `yarn subscriptions:setup` owns. The file holds only PI_MERCHANT_SECRET and
// PI_SUBSCRIPTION_SERVICE_ID, and setup replaces it whole each time. docker-compose.yml mounts the folder read-only
// at /usr/src/app/.subscriptions in the backend container, which is the same place relative to the built code
// (/usr/src/app/build/jobs), so local runs and the container find the file the same way.
export const SETUP_DIRECTORY = path.join(BACKEND, ".subscriptions");
export const SETUP_FILE = path.join(SETUP_DIRECTORY, "settings.env");

// Where each setting comes from, first match wins: variables already in the environment (for example from
// your shell, or PM2 in the Docker deployment), then backend/.subscriptions/settings.env, then backend/.env. Both
// files are found from the built code's location, wherever the job is started from, and either can be missing.
dotenv.config({ path: [SETUP_FILE, path.join(BACKEND, ".env")] });

// What setup and the job accept. setup checks them before writing, so the file only ever holds these characters.
export const SEED_PATTERN = /^S[A-Z2-7]{55}$/;
export const SERVICE_ID_PATTERN = /^\d+$/;

export const DEFAULTS = {
  everyMinutes: 60,
  batchSize: 20,
  mode: "submit" as Mode,
};

// The longest wait Node's timers support (2^31 - 1 ms, about 24.8 days). A longer one would fire right away and
// run the job back to back, paying a fee for every batch each time. (The shortest is 1 minute.)
export const MAX_EVERY_MINUTES = 35791;

export type Mode = "submit" | "simulate";

export type Settings = {
  merchantSecret: string;
  serviceId: string;
  batchSize: number;
  mode: Mode;
};

const env = (name: string) => (process.env[name] || "").trim();

// The settings every run needs. `simulate` (the --simulate flag) wins over SUBSCRIPTION_PROCESS_MODE.
export function readSettings(simulate = false): Settings {
  const merchantSecret = env("PI_MERCHANT_SECRET");
  const serviceId = env("PI_SUBSCRIPTION_SERVICE_ID");

  const missing: string[] = [];
  if (!merchantSecret) missing.push("PI_MERCHANT_SECRET");
  if (!serviceId) missing.push("PI_SUBSCRIPTION_SERVICE_ID");
  if (missing.length > 0) {
    throw new Error(`Missing ${missing.join(" and ")}. Run \`yarn subscriptions:setup\` to set them.`);
  }
  // Checked here so that a typo stops the job right away, even when it's meant to keep running.
  if (!SEED_PATTERN.test(merchantSecret)) {
    throw new Error("PI_MERCHANT_SECRET must be a secret seed: 56 characters starting with S.");
  }
  if (!SERVICE_ID_PATTERN.test(serviceId)) {
    throw new Error("PI_SUBSCRIPTION_SERVICE_ID must be a whole number.");
  }

  // pi-backend takes a limit up to 2^32 - 1 (much smaller batches already hit a transaction's resource limits).
  const batchSize = wholeNumber(
    "SUBSCRIPTION_PROCESS_BATCH_SIZE",
    env("SUBSCRIPTION_PROCESS_BATCH_SIZE"),
    DEFAULTS.batchSize,
    0xffffffff,
  );

  const mode = simulate ? "simulate" : env("SUBSCRIPTION_PROCESS_MODE") || DEFAULTS.mode;
  if (mode !== "submit" && mode !== "simulate") {
    throw new Error('SUBSCRIPTION_PROCESS_MODE must be "submit" or "simulate".');
  }

  return { merchantSecret, serviceId, batchSize, mode };
}

// The interval for a job that keeps running, in minutes: the --every flag, else SUBSCRIPTION_PROCESS_EVERY_MINUTES.
// Only read when the job keeps running, so a one-off run never fails over it.
export function readEveryMinutes(flag?: string): number {
  const [name, text] =
    flag !== undefined
      ? ["--every", flag]
      : ["SUBSCRIPTION_PROCESS_EVERY_MINUTES", env("SUBSCRIPTION_PROCESS_EVERY_MINUTES")];
  return wholeNumber(
    name,
    text,
    flag === undefined ? DEFAULTS.everyMinutes : undefined,
    MAX_EVERY_MINUTES,
    " (For more than about 24 days, schedule `yarn subscriptions:run` with cron instead.)",
  );
}

// A whole number from 1 to max, written in plain digits, or the fallback when the setting is empty.
function wholeNumber(name: string, text: string, fallback: number | undefined, max: number, hint = ""): number {
  if (!text && fallback !== undefined) return fallback;
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < 1 || value > max) {
    throw new Error(`${name} must be a whole number from 1 to ${max}.${hint}`);
  }
  return value;
}
