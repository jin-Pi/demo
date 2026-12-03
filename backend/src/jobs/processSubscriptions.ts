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
import { readEveryMinutes, readSettingSources, readSettings, Settings } from "./subscriptionSettings";

type Totals = { charged: number; failed: number; skipped: number };
// What one call of process returns: the batch's counts and how many subscriptions the service has right now.
type BatchResult = Totals & { total: number };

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

// The batch being sent, if any. Stopping the job (Ctrl-C, or the container stopping) while a batch is being sent
// waits for that call to finish, so its txid and outcome are logged instead of only being visible on chain. A
// second signal stops it right away. Either way the next run can't charge anyone twice: the contract only charges a
// renewal that is due when the transaction executes, and a charge that landed (now or later) moves its due date.
let inFlight: string | undefined;
let stopRequested: { signal: string; code: number } | undefined;
let shutdown: Promise<never> | undefined;
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  process.on(signal, () => {
    if (stopRequested || shutdown) {
      if (inFlight) log(`Stopped during batch ${inFlight} without waiting for it: its transaction may still land.`);
      process.exit(code);
    }
    if (!inFlight) {
      shutdown = exitAfterLogging(code);
      return;
    }
    stopRequested = { signal, code };
    log(`${signal}: waiting for batch ${inFlight} to finish before stopping (send it again to stop right away).`);
  });
}

// Called once the batch that was in flight has finished and been logged.
async function exitIfStopRequested() {
  if (!stopRequested) return;
  log(`Stopped by ${stopRequested.signal} after that batch. The next run collects whatever is still due.`);
  await exitAfterLogging(stopRequested.code);
}

// A batch that failed before acceptance or with a confirmed on-chain failure is tried this many times in total.
const BATCH_ATTEMPTS = 2;
const RETRY_DELAY_MS = 5000;

// What to do when a batch fails, by whether its transaction could have landed:
// - "stop": the transaction may have landed. The SDK's NOT_FOUND detail can also come from a failed send RPC
//   request, and a lagging lookup can miss a transaction. Send nothing more this run.
// - "retry": the transaction was included and failed, was refused by the RPC server, or an RPC request failed
//   before anything was sent. Try once more.
// - "skip": anything else, such as the contract refusing the call in simulation: go on to the next batch. Also when
//   pi-backend already retried (firstAttempt is set; it retries some on-chain failures once itself): that call
//   may have paid two fees, and retrying here could pay two more. When several
//   renewals fall due seconds apart, its retry can hit the next one; the next run collects the batch.
function onFailure(err: unknown): "stop" | "retry" | "skip" {
  if (!(err instanceof PiSubscriptionError)) return "skip";
  switch (err.code) {
    case "transaction_not_confirmed":
      return "stop";
    case "unexpected_response":
      return err.txid ? "stop" : "skip";
    case "transaction_failed":
    case "transaction_rejected":
    case "rpc_error":
      return err.firstAttempt ? "skip" : "retry";
    default:
      return "skip";
  }
}

async function run(settings: Settings): Promise<boolean> {
  const { serviceId, batchSize, mode } = settings;
  const started = Date.now();
  log(`Processing service ${serviceId} (mode ${mode}, batch size ${batchSize})`);

  // How many subscriptions there are to page through, from a free simulation that covers none of them (limit 0),
  // so no single batch's problem can keep the run from reaching the others.
  let total = await countSubscriptions(settings);
  if (total === 0) {
    log("The service has no subscriptions. Nothing to do.");
    return true;
  }

  const totals: Totals = { charged: 0, failed: 0, skipped: 0 };
  let failedBatches = 0;

  // Each batch reports the service's current total, so a subscription added during the run is still reached.
  // (One removed during the run can shift a subscription past the offset already done; the next run gets it.)
  for (let offset = 0; offset < total; offset += batchSize) {
    const outcome = await runBatch(settings, offset);
    if (outcome === "stop" || outcome === "failed") {
      failedBatches += 1;
      if (outcome === "stop") break;
    } else {
      add(totals, outcome);
      total = outcome.total;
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
async function runBatch(settings: Settings, offset: number): Promise<BatchResult | "failed" | "stop"> {
  const range = `[${offset}, ${offset + settings.batchSize})`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const result = await processBatch(settings, offset, range);
      await exitIfStopRequested();
      return result;
    } catch (err) {
      if (shutdown) return shutdown;
      log(`${range} FAILED: ${describeError(err)}`);
      await exitIfStopRequested();
      const next = onFailure(err);
      if (next === "stop") {
        log(
          "Stopping this run: the transaction above may have landed (look up its txid if you need to know). " +
            "The next run collects whatever is still due.",
        );
        return "stop";
      }
      if (next === "skip" || attempt === BATCH_ATTEMPTS) {
        if (next === "skip" && err instanceof PiSubscriptionError && err.firstAttempt) {
          log(`${range} not retried here: pi-backend already retried it. The next run collects it.`);
        }
        return "failed";
      }
      log(`${range} retrying in ${RETRY_DELAY_MS / 1000}s...`);
      await sleep(RETRY_DELAY_MS);
    }
  }
}

function simulate({ merchantSecret, serviceId }: Settings, offset: number, limit: number): Promise<BatchResult> {
  return SmartContract.Subscription.process(merchantSecret, serviceId, offset, limit, { mode: "simulate" });
}

// The service's subscription count. It sends nothing, so after a failed RPC request it's simply tried once more.
// Any other failure (e.g. a wrong service id, or a wallet that doesn't own it) concerns every batch: the run fails.
async function countSubscriptions(settings: Settings): Promise<number> {
  try {
    return (await simulate(settings, 0, 0)).total;
  } catch (err) {
    if (!(err instanceof PiSubscriptionError && err.code === "rpc_error")) throw err;
    log(`Counting subscriptions FAILED: ${describeError(err)}. Retrying in ${RETRY_DELAY_MS / 1000}s...`);
    await sleep(RETRY_DELAY_MS);
    return (await simulate(settings, 0, 0)).total;
  }
}

// Runs one batch and logs what it did. In submit mode, the job calls the SDK to send only if its preview would
// charge someone or turn someone's auto-renew off. State can change after that preview, so a transaction that
// lands can pay a fee even if it changes no subscriptions.
async function processBatch(settings: Settings, offset: number, range: string): Promise<BatchResult> {
  const { merchantSecret, serviceId, batchSize, mode } = settings;
  const simulated = await simulate(settings, offset, batchSize);
  if (shutdown) return shutdown;
  if (mode === "simulate") return logBatch(range, mode, simulated);
  if (simulated.charged === 0 && simulated.failed === 0) {
    log(`${range} nothing due: skipped ${simulated.skipped} (not sent, no fee)`);
    return simulated;
  }
  inFlight = range;
  try {
    const submitted = await SmartContract.Subscription.process(merchantSecret, serviceId, offset, batchSize);
    const { txid, ledger, result } = submitted;
    // When pi-backend retried, the first transaction was included and failed: its fee was paid too, so log it.
    // (Read loosely: not every pi-backend 1.0.0 build declares firstAttempt on the result's type.)
    const { firstAttempt } = submitted as { firstAttempt?: { txid: string; detail: string } };
    const retried = firstAttempt
      ? `; pi-backend retried it: first attempt ${firstAttempt.txid} failed with ${firstAttempt.detail}`
      : "";
    return logBatch(range, mode, result, `txid ${txid}, ledger ${ledger}${retried}`);
  } finally {
    inFlight = undefined;
  }
}

function logBatch(range: string, mode: Settings["mode"], result: BatchResult, note?: string): BatchResult {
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

function logError(message: string) {
  console.error(`[${new Date().toISOString()}] [process-subscriptions] ${message}`);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Drain logs before explicitly exiting. PM2 pipes stdout and stderr, so process.exit can otherwise
// drop queued output, including the last transaction hash.
async function exitAfterLogging(code: number): Promise<never> {
  await Promise.all(
    [process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.write("", () => resolve()))),
  );
  process.exit(code);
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
  const sources = readSettingSources();
  const settings = readSettings(sources, values.simulate);
  const keepRunning = values.start || values.every !== undefined;

  if (!keepRunning) return (await run(settings)) ? 0 : 1;
  const everyMinutes = readEveryMinutes(sources, values.every);

  // One run at a time: the next run starts `everyMinutes` after the previous one ends, so runs never overlap.
  // A run that fails is reported on stderr with a line of its own ("RUN FAILED"), for alerts on the logs.
  log(`Running every ${everyMinutes} minute(s). Press Ctrl-C to stop.`);
  for (;;) {
    const next = `Next run in ${everyMinutes} minute(s).`;
    try {
      if (!(await run(settings))) logError(`RUN FAILED: some batches failed (see above). ${next}`);
    } catch (err) {
      // The SDK checks the seed checksum and validates the full u64 service ID before making any RPC calls.
      if (err instanceof PiSubscriptionError && ["invalid_merchant_secret", "invalid_service_id"].includes(err.code)) {
        throw err;
      }
      logError(`RUN FAILED: ${describeError(err)}. ${next}`);
    }
    await sleep(everyMinutes * 60 * 1000);
  }
}

// Exit explicitly: under PM2 the IPC channel to the PM2 daemon would otherwise keep the process alive.
main()
  .then(exitAfterLogging)
  .catch((err) => {
    logError(`FAILED: ${describeError(err)}`);
    return exitAfterLogging(1);
  });
