// Collects due subscription renewals for one service on Pi's Subscription contract.
//
// Renewals don't happen on their own: the merchant (the wallet that owns the service) has to call the
// contract's `process` at least once per billing period. This script does that from the server with
// pi-backend's SmartContract.Subscription.process, one batch of subscriptions per transaction.
// See README.md in this folder, and doc/subscription-processing.md for the details.
//
// Usage (from backend/):
//   yarn subscriptions:setup      save your merchant secret and service id (once)
//   yarn subscriptions:preview    run once as a preview: spends nothing
//   yarn subscriptions:run        run once
//   yarn subscriptions:start      keep running, every SUBSCRIPTION_PROCESS_EVERY_MINUTES (default 60), until Ctrl-C
//
// Flags, if you run the built file directly (node build/jobs/processSubscriptions.js):
//   --simulate      preview only
//   --start         keep running at the configured interval
//   --every <min>   keep running every <min> minutes
//
// Settings: see subscriptionSettings.ts. Run once, it exits with status 0 when every batch ran, 1 otherwise,
// so cron (or whatever runs it) can alert on failures.

import { parseArgs } from "util";
import { SmartContract, PiSubscriptionError } from "pi-backend";
import { readEveryMinutes, readSettings, Settings } from "./subscriptionSettings";

type Totals = { charged: number; failed: number; skipped: number };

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

// The batch being sent, if any, for the log line when the job is stopped (Ctrl-C, or the container stopping).
let inFlight: string | undefined;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.on(signal, () => {
    if (inFlight) log(`Stopped during batch ${inFlight}. The next run collects whatever is still due.`);
    process.exit(code);
  });
}

// A batch that failed in a way that can't have charged anyone is tried this many times in total.
const BATCH_ATTEMPTS = 2;
const RETRY_DELAY_MS = 5000;

// What to do when a batch fails, by whether its transaction could have landed:
// - "stop": it was sent and may have landed (the outcome is unknown, or the result couldn't be read). Send nothing
//   more this run; the next run collects whatever is still due, and the contract never charges a renewal twice.
// - "retry": it definitely didn't land (included but failed, refused by the RPC server, or expired without being
//   included: NOT_FOUND), or an RPC request failed before anything was sent. At most a fee was spent, so try again.
//   pi-backend already retries the usual on-chain failure, a subscription falling due mid-call, once itself; when
//   several fall due seconds apart, its retry can hit the next one, and this retry 5 s later usually gets through.
// - "skip": anything else, such as the contract refusing the call in simulation: go on to the next batch.
function onFailure(err: unknown): "stop" | "retry" | "skip" {
  if (!(err instanceof PiSubscriptionError)) return "skip";
  switch (err.code) {
    case "transaction_not_confirmed":
      return err.detail === "NOT_FOUND" ? "retry" : "stop";
    case "unexpected_response":
      return err.txid ? "stop" : "skip";
    case "transaction_failed":
    case "transaction_rejected":
    case "rpc_error":
      return "retry";
    default:
      return "skip";
  }
}

async function run(settings: Settings): Promise<boolean> {
  const { serviceId, batchSize, mode } = settings;
  const started = Date.now();
  log(`Processing service ${serviceId} (mode ${mode}, batch size ${batchSize})`);

  // A free preview of the first batch tells us how many subscriptions there are to page through.
  const preview = await previewFirstBatch(settings);
  const total = preview.total;
  if (total === 0) {
    log("The service has no subscriptions. Nothing to do.");
    return true;
  }

  const totals: Totals = { charged: 0, failed: 0, skipped: 0 };
  let failedBatches = 0;

  for (let offset = 0; offset < total; offset += batchSize) {
    const outcome = await runBatch(settings, offset, total, preview);
    if (outcome === "stop" || outcome === "failed") {
      failedBatches += 1;
      if (outcome === "stop") break;
    } else {
      add(totals, outcome);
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

// Runs the batch starting at offset, trying it once more when that's safe (see onFailure). Returns what it did,
// or "failed", or "stop" when the run must end here.
async function runBatch(
  settings: Settings,
  offset: number,
  total: number,
  preview: Totals,
): Promise<Totals | "failed" | "stop"> {
  const range = `[${offset}, ${Math.min(offset + settings.batchSize, total)})`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      // In simulate mode, the first batch was already simulated for the preview.
      if (settings.mode === "simulate" && offset === 0) return logBatch(range, settings.mode, preview);
      return await processBatch(settings, offset, range);
    } catch (err) {
      log(`${range} FAILED: ${describeError(err)}`);
      const next = onFailure(err);
      if (next === "stop") {
        log(
          "Stopping this run: the transaction above may have landed (look up its txid if you need to know). " +
            "The next run collects whatever is still due.",
        );
        return "stop";
      }
      if (next === "skip" || attempt === BATCH_ATTEMPTS) return "failed";
      log(`${range} retrying in ${RETRY_DELAY_MS / 1000}s...`);
      await sleep(RETRY_DELAY_MS);
    }
  }
}

function simulateBatch({ merchantSecret, serviceId, batchSize }: Settings, offset: number) {
  return SmartContract.Subscription.process(merchantSecret, serviceId, offset, batchSize, { mode: "simulate" });
}

// The preview sends nothing, so after a failed RPC request it's simply tried once more.
async function previewFirstBatch(settings: Settings) {
  try {
    return await simulateBatch(settings, 0);
  } catch (err) {
    if (!(err instanceof PiSubscriptionError && err.code === "rpc_error")) throw err;
    log(`Preview FAILED: ${describeError(err)}. Retrying in ${RETRY_DELAY_MS / 1000}s...`);
    await sleep(RETRY_DELAY_MS);
    return simulateBatch(settings, 0);
  }
}

// Runs one batch (a preview in simulate mode) and logs what it did.
async function processBatch(settings: Settings, offset: number, range: string): Promise<Totals> {
  const { merchantSecret, serviceId, batchSize, mode } = settings;
  if (mode === "simulate") return logBatch(range, mode, await simulateBatch(settings, offset));
  inFlight = range;
  try {
    const { txid, ledger, result } = await SmartContract.Subscription.process(
      merchantSecret,
      serviceId,
      offset,
      batchSize,
    );
    return logBatch(range, mode, result, `txid ${txid}, ledger ${ledger}`);
  } finally {
    inFlight = undefined;
  }
}

function logBatch(range: string, mode: Settings["mode"], result: Totals, note?: string): Totals {
  const counts =
    mode === "simulate"
      ? `would charge ${result.charged}, fail ${result.failed}, skip ${result.skipped}`
      : `charged ${result.charged}, failed ${result.failed}, skipped ${result.skipped}`;
  log(`${range} ${counts}${note ? ` (${note})` : ""}`);
  return result;
}

function add(totals: Totals, result: Totals) {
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
  const { values } = parseArgs({
    options: {
      simulate: { type: "boolean", default: false },
      start: { type: "boolean", default: false },
      every: { type: "string" },
    },
  });
  // Bad flags or settings stop the job right away, even when it's meant to keep running.
  const settings = readSettings(values.simulate);
  const keepRunning = values.start || values.every !== undefined;

  if (!keepRunning) return (await run(settings)) ? 0 : 1;
  const everyMinutes = readEveryMinutes(values.every);

  // One run at a time: the next run starts `everyMinutes` after the previous one ends, so runs never overlap.
  log(`Running every ${everyMinutes} minute(s). Press Ctrl-C to stop.`);
  for (;;) {
    try {
      await run(settings);
    } catch (err) {
      log(`FAILED: ${describeError(err)}`);
    }
    await sleep(everyMinutes * 60 * 1000);
  }
}

// Exit explicitly: under PM2 the IPC channel to the PM2 daemon would otherwise keep the process alive.
main()
  .then((code) => process.exit(code))
  .catch((err) => {
    log(`FAILED: ${describeError(err)}`);
    process.exit(1);
  });
