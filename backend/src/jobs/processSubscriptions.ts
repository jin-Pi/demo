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
import { readSettings, Settings } from "./subscriptionSettings";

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

// A batch that failed in a way that can't have charged anyone is tried this many times in total.
const BATCH_ATTEMPTS = 2;
const RETRY_DELAY_MS = 5000;

// A transaction pi-backend gave up on after its validity window had passed, still not found: it can no longer be
// included, so it didn't run (typically another transaction from the same wallet took its sequence number).
function expiredUnseen(err: unknown): boolean {
  return err instanceof PiSubscriptionError && err.code === "transaction_not_confirmed" && err.detail === "NOT_FOUND";
}

// Errors after which the transaction may have landed (it was sent, but the outcome is unknown, or the result
// couldn't be read). The job stops rather than send it again; the next run collects whatever is still due.
function mayHaveLanded(err: unknown): boolean {
  return (
    err instanceof PiSubscriptionError &&
    !!err.txid &&
    !expiredUnseen(err) &&
    (err.code === "transaction_not_confirmed" || err.code === "unexpected_response")
  );
}

// Errors after which the transaction definitely didn't land, so sending the batch again is safe:
// - transaction_failed: included but failed, which changes nothing but the fee (pi-backend already retries the
//   usual cause, a subscription falling due mid-call, once itself);
// - transaction_rejected: the RPC server refused it (e.g. TRY_AGAIN_LATER, or txBadSeq when another transaction
//   from the same wallet took the sequence number);
// - transaction_not_confirmed with detail NOT_FOUND: never included, and its validity window is over.
function safeToRetry(err: unknown): boolean {
  return (
    expiredUnseen(err) ||
    (err instanceof PiSubscriptionError && (err.code === "transaction_failed" || err.code === "transaction_rejected"))
  );
}

async function run(settings: Settings): Promise<boolean> {
  const { merchantSecret, serviceId, batchSize, mode } = settings;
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

  const totals: Totals = { charged: 0, failed: 0, skipped: 0 };
  let failedBatches = 0;

  for (let offset = 0; offset < total; offset += batchSize) {
    const range = `[${offset}, ${Math.min(offset + batchSize, total)})`;
    let outcome: "done" | "failed" | "stop" = "failed";
    for (let attempt = 1; attempt <= BATCH_ATTEMPTS; attempt += 1) {
      try {
        if (mode === "simulate") {
          // The first batch was already simulated for the preview above.
          const result =
            offset === 0
              ? preview
              : await SmartContract.Subscription.process(merchantSecret, serviceId, offset, batchSize, {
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
        outcome = "done";
        break;
      } catch (err) {
        log(`${range} FAILED: ${describeError(err)}`);
        if (mayHaveLanded(err)) {
          // The transaction may already have landed: don't send it again now. The next run collects whatever is
          // still due (the contract never charges a renewal twice), so nothing needs doing unless it keeps happening.
          log(
            "Stopping this run: the transaction above may have landed (look up its txid if you need to know). " +
              "The next run collects whatever is still due.",
          );
          outcome = "stop";
          break;
        }
        if (attempt < BATCH_ATTEMPTS && safeToRetry(err)) {
          // It definitely didn't land (and changed nothing but the fee), so sending it again is safe.
          log(`${range} retrying in ${RETRY_DELAY_MS / 1000}s...`);
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        break; // Not sent, or still failing: move on to the next batch.
      }
    }
    if (outcome !== "done") failedBatches += 1;
    if (outcome === "stop") break;
  }

  const verb = mode === "simulate" ? "would charge" : "charged";
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  log(
    `Done in ${seconds}s: ${verb} ${totals.charged}, failed ${totals.failed}, skipped ${totals.skipped} ` +
      `of ${total} subscription(s); ${failedBatches} batch(es) failed.`,
  );
  return failedBatches === 0;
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
  const settings = readSettings({ simulate: values.simulate, everyMinutes: values.every });
  const keepRunning = values.start || values.every !== undefined;

  if (!keepRunning) return (await run(settings)) ? 0 : 1;

  // One run at a time: the next run starts `everyMinutes` after the previous one ends, so runs never overlap.
  log(`Running every ${settings.everyMinutes} minute(s). Press Ctrl-C to stop.`);
  for (;;) {
    try {
      await run(settings);
    } catch (err) {
      log(`FAILED: ${describeError(err)}`);
    }
    await sleep(settings.everyMinutes * 60 * 1000);
  }
}

// Exit explicitly: under PM2 the IPC channel to the PM2 daemon would otherwise keep the process alive.
main()
  .then((code) => process.exit(code))
  .catch((err) => {
    log(`FAILED: ${describeError(err)}`);
    process.exit(1);
  });
