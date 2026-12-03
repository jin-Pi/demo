// `yarn subscriptions:setup`: asks for the two settings the subscription processing job needs, checks them
// against the Subscription contract, and saves them to backend/.env.subscriptions. Local runs and the Docker
// deployment both read that file. Nothing is saved if the check fails. Run it again any time to change them.
//
// Setup owns that file and rewrites it whole. It never edits backend/.env or the root .env.

import fs from "fs";
import path from "path";
import readline from "readline";
import { SmartContract, PiSubscriptionError } from "pi-backend";
import { SEED_PATTERN, SERVICE_ID_PATTERN, SETUP_FILE } from "./subscriptionSettings";

const BACKEND = path.dirname(SETUP_FILE);
const REPOSITORY_ROOT = path.resolve(BACKEND, "..");
const SETTING_NAMES = ["PI_MERCHANT_SECRET", "PI_SUBSCRIPTION_SERVICE_ID"];

// Reads answers one line at a time. Works when typing and when the answers are piped in.
function createPrompter() {
  // No history, so the hidden secret can't be brought back with the Up arrow at the next question.
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    // Readline normally checks stdout. Raw mode has to follow stdin to prevent the terminal from echoing the seed.
    terminal: process.stdin.isTTY === true,
    historySize: 0,
  });
  // Readline handles Ctrl-C itself in raw mode. Closing alone would let a pending ownership check save later.
  rl.on("SIGINT", () => {
    rl.close();
    process.exit(130);
  });
  const lines = rl[Symbol.asyncIterator]();
  // Hide what's typed for the secret: it never appears on screen. The question is readline's prompt, so it stays
  // on screen when readline redraws the line (for example after Backspace).
  let muted = false;
  const internal = rl as unknown as { _writeToOutput: (s: string) => void };
  const write = internal._writeToOutput.bind(rl);
  internal._writeToOutput = (s: string) => {
    if (!muted) write(s);
    else if (s.startsWith(rl.getPrompt())) write(rl.getPrompt());
  };

  // With piped answers, readline closes as soon as the input ends, while lines are still waiting to be read.
  let closed = false;
  rl.on("close", () => (closed = true));

  async function ask(question: string, hidden = false): Promise<string> {
    if (closed) {
      process.stdout.write(question);
    } else {
      rl.setPrompt(question);
      rl.prompt();
    }
    muted = hidden;
    const { value, done } = await lines.next();
    muted = false;
    if (hidden) process.stdout.write("\n");
    if (done) throw new Error("Setup cancelled: no answer given. Nothing was saved.");
    return String(value).trim();
  }
  return { ask, close: () => rl.close() };
}

// Replaces backend/.env.subscriptions with exactly these settings. The values have been checked against
// SEED_PATTERN and SERVICE_ID_PATTERN, so they need no quoting in either dotenv or Docker Compose.
function writeSetupFile(merchantSecret: string, serviceId: string) {
  const shown = path.relative(process.cwd(), SETUP_FILE);
  // Refuse a symlink (or anything else that isn't a plain file) instead of silently replacing it.
  const existing = fs.lstatSync(SETUP_FILE, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) {
    throw new Error(`${shown} isn't a regular file, so it wasn't changed. Remove it and run setup again.`);
  }
  const text = [
    "# Written by `yarn subscriptions:setup`, which replaces this whole file each time it runs.",
    "# Never commit or share it. Put other settings in backend/.env (local runs) or the root .env (Docker).",
    `PI_MERCHANT_SECRET=${merchantSecret}`,
    `PI_SUBSCRIPTION_SERVICE_ID=${serviceId}`,
    "",
  ].join("\n");

  // Write privately next to it, then rename over it, so a reader sees either the old file or the new one. The
  // temporary name starts with .env.subscriptions, which Git and Docker ignore, in case setup is killed midway.
  const temporaryDirectory = fs.mkdtempSync(`${SETUP_FILE}.`);
  const temporaryFile = path.join(temporaryDirectory, "settings");
  try {
    const fd = fs.openSync(temporaryFile, "wx", 0o600);
    try {
      fs.writeFileSync(fd, Buffer.from(text));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporaryFile, SETUP_FILE);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

// Earlier versions saved these settings in backend/.env or the root .env. A line match can also be part of a
// quoted multiline value, so use it only to identify files the user can check.
function filesWithPossibleLeftovers(): string[] {
  const names = SETTING_NAMES.join("|");
  const assignment = new RegExp(String.raw`^[ \t]*(?:export[ \t]+)?(?:${names})[ \t]*[=:][ \t]*\S`, "m");
  return [path.join(BACKEND, ".env"), path.join(REPOSITORY_ROOT, ".env")]
    .filter((file) => {
      try {
        return assignment.test(fs.readFileSync(file, "utf8"));
      } catch {
        return false;
      }
    })
    .map((file) => path.relative(process.cwd(), file));
}

async function main(): Promise<number> {
  const { ask, close } = createPrompter();
  try {
    console.log("Subscription processing setup. You need two things:");
    console.log("  - the secret seed (starts with S) of the wallet that owns your subscription service");
    console.log("  - the service's id\n");

    const merchantSecret = await ask("Merchant wallet secret seed (hidden): ", true);
    const serviceId = await ask("Subscription service id: ");
    // Checked here too (pi-backend checks them as well) because only these characters may go into the file.
    if (!SEED_PATTERN.test(merchantSecret)) {
      console.log("Not saved. The secret seed must be 56 characters starting with S.");
      return 1;
    }
    if (!SERVICE_ID_PATTERN.test(serviceId)) {
      console.log("Not saved. The service id must be a whole number.");
      return 1;
    }

    console.log("\nChecking on Pi Testnet (nothing is sent)...");
    try {
      const preview = await SmartContract.Subscription.process(merchantSecret, serviceId, 0, 0, { mode: "simulate" });
      console.log(`OK: this wallet owns service ${serviceId}, which has ${preview.total} subscription(s).`);
    } catch (err) {
      console.log(`Not saved. ${err instanceof PiSubscriptionError ? `${err.code}: ${err.message}` : String(err)}`);
      if (err instanceof PiSubscriptionError && err.contractErrorName === "NotServiceOwner") {
        console.log("Use the secret seed of the wallet that registered this service.");
      }
      return 1;
    }

    writeSetupFile(merchantSecret, serviceId);
    console.log(`Saved to ${path.relative(process.cwd(), SETUP_FILE)} (only you can read it).`);
    for (const file of filesWithPossibleLeftovers()) {
      console.log(
        `Note: Check ${file} for standalone PI_MERCHANT_SECRET or PI_SUBSCRIPTION_SERVICE_ID assignments ` +
          "from an earlier setup. Remove them if present.",
      );
    }

    console.log("\nNext:");
    console.log("  yarn subscriptions:preview   see what would be charged (spends nothing)");
    console.log("  yarn subscriptions:start     start collecting renewals on a schedule (Ctrl-C to stop)");
    console.log("Docker: run `docker-compose up -d --build backend` from the repository root to use the same file.");
    console.log("Docker defaults to preview. Set SUBSCRIPTION_PROCESS_MODE=submit in the root .env to collect renewals.");
    return 0;
  } finally {
    close();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
