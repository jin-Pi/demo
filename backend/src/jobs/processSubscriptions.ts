// Collects due subscription renewals for one service on Pi's Subscription contract.
//
// Renewals don't happen on their own: the merchant (the wallet that owns the service) has to call the
// contract's `process` at least once per billing period. This script does that from the server with
// pi-backend's SmartContract.Subscription.process, one batch of subscriptions per transaction, so it can
// run from cron. See doc/subscription-processing.md.
//
// Configuration comes from the environment only (a .env file works in development):
//   PI_MERCHANT_SECRET                 required: secret seed (S...) of the wallet that owns the service
//   PI_SUBSCRIPTION_SERVICE_ID         required: the service's id on the Subscription contract
//   SUBSCRIPTION_PROCESS_BATCH_SIZE    optional: subscriptions per transaction (default 20)
//   SUBSCRIPTION_PROCESS_MODE          optional: "submit" (default) sends transactions,
//                                      "simulate" only previews each batch and spends nothing
//
// Usage (from backend/, after `yarn build`):
//   yarn process-subscriptions               run once
//   yarn process-subscriptions --simulate    run once as a preview: spends nothing
//   yarn process-subscriptions --every 5     keep running, every 5 minutes, until Ctrl-C (no cron needed)
//
// Run once, it exits with status 0 when every batch ran, 1 otherwise, so cron (or whatever runs it) can
// alert on failures.

import { parseArgs } from "util";
import dotenv from "dotenv";
import { SmartContract, PiSubscriptionError } from "pi-backend";

dotenv.config();

const DEFAULT_BATCH_SIZE = 20;

type Mode = "submit" | "simulate";

type Config = {
  merchantSecret: string;
  serviceId: string;
  batchSize: number;
  mode: Mode;
};

type Options = {
  simulate: boolean;
  everyMinutes: number | null;
};

function readOptions(): Options {
  const { values } = parseArgs({
    options: {
      simulate: { type: "boolean", default: false },
      every: { type: "string" },
    },
  });
  if (values.every === undefined) return { simulate: !!values.simulate, everyMinutes: null };

  const everyMinutes = Number(values.every);
  if (!Number.isFinite(everyMinutes) || everyMinutes <= 0) {
    throw new Error(`--every takes a number of minutes greater than 0, got "${values.every}".`);
  }
  return { simulate: !!values.simulate, everyMinutes };
}

function readConfig(options: Options): Config {
  const merchantSecret = (process.env.PI_MERCHANT_SECRET || "").trim();
  const serviceId = (process.env.PI_SUBSCRIPTION_SERVICE_ID || "").trim();
  const batchSizeText = (process.env.SUBSCRIPTION_PROCESS_BATCH_SIZE || "").trim();
  const modeText = options.simulate ? "simulate" : (process.env.SUBSCRIPTION_PROCESS_MODE || "submit").trim();

  const missing: string[] = [];
  if (!merchantSecret) missing.push("PI_MERCHANT_SECRET");
  if (!serviceId) missing.push("PI_SUBSCRIPTION_SERVICE_ID");
  if (missing.length > 0) {
    throw new Error(`Missing environment variable(s): ${missing.join(", ")}. See doc/subscription-processing.md.`);
  }

  const batchSize = batchSizeText ? Number(batchSizeText) : DEFAULT_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`SUBSCRIPTION_PROCESS_BATCH_SIZE must be a positive integer, got "${batchSizeText}".`);
  }

  if (modeText !== "submit" && modeText !== "simulate") {
    throw new Error(`SUBSCRIPTION_PROCESS_MODE must be "submit" or "simulate", got "${modeText}".`);
  }

  return { merchantSecret, serviceId, batchSize, mode: modeText };
}

function describeError(err: unknown): string {
  if (err instanceof PiSubscriptionError) {
    // The message already names the contract error (e.g. NotServiceOwner) when there is one.
    const parts = [`${err.code}: ${err.message}`];
    if (err.detail) parts.push(`detail ${err.detail}`);
    if (err.txid) parts.push(`txid ${err.txid}`);
    return parts.join(" | ");
  }
  return err instanceof Error ? err.message : String(err);
}

async function run(config: Config): Promise<boolean> {
  const { merchantSecret, serviceId, batchSize, mode } = config;
  const started = Date.now();
  log(`Processing service ${serviceId} (mode ${mode}, batch size ${batchSize})`);

  // A free preview of the first batch tells us how many subscriptions there are to page through.
  const preview = await SmartContract.Subscription.process(merchantSecret, serviceId, 0, batchSize, {
    mode: "simulate",
  });
  const total = preview.total;
  if (total === 0) {
    log("The service has no subscriptions. Nothing to do.");
    return true;
  }

  const totals = { charged: 0, failed: 0, skipped: 0 };
  let failedBatches = 0;

  for (let offset = 0; offset < total; offset += batchSize) {
    const range = `[${offset}, ${Math.min(offset + batchSize, total)})`;
    try {
      if (mode === "simulate") {
        const result = await SmartContract.Subscription.process(merchantSecret, serviceId, offset, batchSize, {
          mode: "simulate",
        });
        log(`${range} would charge ${result.charged}, fail ${result.failed}, skip ${result.skipped}`);
        add(totals, result);
      } else {
        const { txid, ledger, result } = await SmartContract.Subscription.process(
          merchantSecret,
          serviceId,
          offset,
          batchSize,
        );
        log(`${range} charged ${result.charged}, failed ${result.failed}, skipped ${result.skipped} (txid ${txid}, ledger ${ledger})`);
        add(totals, result);
      }
    } catch (err) {
      failedBatches += 1;
      log(`${range} FAILED: ${describeError(err)}`);

      // With a txid the transaction may already have landed: don't send it again blindly. Look the txid up
      // first; the next scheduled run will pick up anything that is still due.
      if (err instanceof PiSubscriptionError && err.txid) {
        log("Stopping here: check the txid above before running this batch again.");
        break;
      }
      // Otherwise the batch was never sent: keep going with the next one.
    }
  }

  const verb = mode === "simulate" ? "would charge" : "charged";
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  log(
    `Done in ${seconds}s: ${verb} ${totals.charged}, failed ${totals.failed}, skipped ${totals.skipped} ` +
      `of ${total} subscription(s); ${failedBatches} batch(es) failed.`,
  );
  return failedBatches === 0;
}

function add(totals: { charged: number; failed: number; skipped: number }, result: { charged: number; failed: number; skipped: number }) {
  totals.charged += result.charged;
  totals.failed += result.failed;
  totals.skipped += result.skipped;
}

function log(message: string) {
  console.log(`[${new Date().toISOString()}] [process-subscriptions] ${message}`);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<number> {
  // Bad flags or settings stop the job right away, even with --every.
  const options = readOptions();
  const config = readConfig(options);

  if (options.everyMinutes === null) return (await run(config)) ? 0 : 1;

  // One run at a time: the next run starts `everyMinutes` after the previous one ends, so runs never overlap.
  log(`Running every ${options.everyMinutes} minute(s). Press Ctrl-C to stop.`);
  for (;;) {
    try {
      await run(config);
    } catch (err) {
      log(`FAILED: ${describeError(err)}`);
    }
    await sleep(options.everyMinutes * 60 * 1000);
  }
}

// Exit explicitly: under PM2 the IPC channel to the PM2 daemon would otherwise keep the process alive.
main()
  .then((code) => process.exit(code))
  .catch((err) => {
    log(`FAILED: ${describeError(err)}`);
    process.exit(1);
  });
