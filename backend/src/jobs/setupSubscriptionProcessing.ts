// `yarn subscriptions:setup`: asks for the merchant secret seed and service id, checks them against the
// Subscription contract, and saves them to backend/.subscriptions/settings.env, which local runs and the Docker
// deployment both read. Nothing is saved if a check fails. Run it again any time to change them.
//
// Setup owns that folder and file, and rewrites the file whole. It never edits backend/.env or the root .env.

import fs from "fs";
import path from "path";
import readline from "readline";
import { SmartContract, PiSubscriptionError } from "pi-backend";
import {
  readRegularSettingsFile,
  SEED_PATTERN,
  SERVICE_ID_PATTERN,
  SETUP_DIRECTORY,
  SETUP_FILE,
} from "./subscriptionSettings";

const BACKEND = path.dirname(SETUP_DIRECTORY);
const REPOSITORY_ROOT = path.resolve(BACKEND, "..");
const SETTING_NAMES = ["PI_MERCHANT_SECRET", "PI_SUBSCRIPTION_SERVICE_ID"];
// Where an earlier version of setup saved the settings. Nothing reads it any more.
const EARLIER_SETUP_FILE = path.join(BACKEND, ".env.subscriptions");
const shown = (file: string) => path.relative(process.cwd(), file);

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

// Creates backend/.subscriptions (mode 700) if it's missing, and makes an existing one private. Refuses a symlink
// or anything else that isn't a plain folder, instead of writing through it.
function prepareSetupDirectory() {
  const existing = fs.lstatSync(SETUP_DIRECTORY, { throwIfNoEntry: false });
  if (!existing) {
    fs.mkdirSync(SETUP_DIRECTORY, { mode: 0o700 });
  } else if (!existing.isDirectory()) {
    throw new Error(`${shown(SETUP_DIRECTORY)} isn't a folder, so nothing was saved. Remove it and run setup again.`);
  }
  try {
    // mkdir applies the umask, and Docker creates a missing folder it mounts with mode 755.
    fs.chmodSync(SETUP_DIRECTORY, 0o700);
  } catch (err) {
    throw new Error(
      `Couldn't make ${shown(SETUP_DIRECTORY)} private (${(err as NodeJS.ErrnoException).code}), so nothing was ` +
        "saved. If Docker created it, it may belong to root: change its owner to you (sudo chown) or run setup as root.",
    );
  }
}

// Replaces backend/.subscriptions/settings.env with exactly these settings. The values have been checked against
// SEED_PATTERN and SERVICE_ID_PATTERN, so they need no quoting.
function writeSetupFile(merchantSecret: string, serviceId: string) {
  prepareSetupDirectory();
  // Refuse a symlink (or anything else that isn't a plain file) instead of silently replacing it.
  const existing = fs.lstatSync(SETUP_FILE, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) {
    throw new Error(`${shown(SETUP_FILE)} isn't a regular file, so it wasn't changed. Remove it and run setup again.`);
  }
  const text = [
    "# Written by `yarn subscriptions:setup`, which replaces this whole file each time it runs.",
    "# Never commit or share it. Put other settings in backend/.env (local runs) or the root .env (Docker).",
    `PI_MERCHANT_SECRET=${merchantSecret}`,
    `PI_SUBSCRIPTION_SERVICE_ID=${serviceId}`,
    "",
  ].join("\n");

  // Write the whole file privately next to it, then rename it over the old one, so a reader sees either the old
  // file or the new one. The temporary file is in the same ignored folder, in case setup is killed midway.
  const temporaryFile = path.join(SETUP_DIRECTORY, `.settings.env.${process.pid}.${Date.now()}`);
  try {
    const fd = fs.openSync(temporaryFile, "wx", 0o600);
    try {
      // The umask can remove owner permissions too. Set the final mode before replacing the old file.
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, Buffer.from(text));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporaryFile, SETUP_FILE);
  } finally {
    fs.rmSync(temporaryFile, { force: true });
  }
}

// Checks on Pi Testnet, without sending anything, that the wallet owns the service. Prints why when it doesn't.
async function checkOwnership(merchantSecret: string, serviceId: string): Promise<boolean> {
  console.log("\nChecking on Pi Testnet (nothing is sent)...");
  try {
    const preview = await SmartContract.Subscription.process(merchantSecret, serviceId, 0, 0, { mode: "simulate" });
    console.log(`OK: this wallet owns service ${serviceId}, which has ${preview.total} subscription(s).`);
    return true;
  } catch (err) {
    console.log(`Not saved. ${err instanceof PiSubscriptionError ? `${err.code}: ${err.message}` : String(err)}`);
    if (err instanceof PiSubscriptionError && err.contractErrorName === "NotServiceOwner") {
      console.log("Use the secret seed of the wallet that registered this service.");
    }
    return false;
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
        return assignment.test(readRegularSettingsFile(file).toString("utf8"));
      } catch {
        return false;
      }
    })
    .map(shown);
}

// Points out where earlier versions of setup left the secret, without changing or printing those files.
function pointOutLeftovers() {
  if (fs.lstatSync(EARLIER_SETUP_FILE, { throwIfNoEntry: false })) {
    console.log(
      `Note: ${shown(EARLIER_SETUP_FILE)} is from an earlier version of setup and is no longer read. ` +
        "It holds a merchant secret seed: delete it.",
    );
  }
  for (const file of filesWithPossibleLeftovers()) {
    console.log(
      `Note: Check ${file} for standalone PI_MERCHANT_SECRET or PI_SUBSCRIPTION_SERVICE_ID assignments ` +
        "from an earlier setup. Remove them if present.",
    );
  }
}

function printNextSteps() {
  console.log("\nNext:");
  console.log("  yarn subscriptions:preview   see what would be charged (spends nothing)");
  console.log("  yarn subscriptions:start     start collecting renewals on a schedule (Ctrl-C to stop)");
  // Recreate, not just `up -d`: Compose can't see a change inside a mounted folder, so it would keep the old job.
  console.log("Docker: run `docker-compose up -d --build --force-recreate backend` from the repository root to use");
  console.log("the same file (the container reads it when it starts).");
  console.log("If Compose says the project network needs to be recreated, see doc/subscription-processing.md.");
  console.log("Docker defaults to preview. Set SUBSCRIPTION_PROCESS_MODE=submit in the root .env to collect renewals.");
}

// Prompt, validate, check ownership, write.
async function main(): Promise<number> {
  const { ask, close } = createPrompter();
  try {
    console.log("Subscription processing setup. You need two things:");
    console.log("  - the secret seed (starts with S) of the wallet that owns your subscription service");
    console.log("  - the service's id\n");
    const merchantSecret = await ask("Merchant wallet secret seed (hidden): ", true);
    const serviceId = await ask("Subscription service id: ");

    // pi-backend checks them too, but only these characters may go into the file.
    if (!SEED_PATTERN.test(merchantSecret)) {
      console.log("Not saved. The secret seed must be 56 characters starting with S.");
      return 1;
    }
    if (!SERVICE_ID_PATTERN.test(serviceId)) {
      console.log("Not saved. The service id must be a whole number.");
      return 1;
    }
    if (!(await checkOwnership(merchantSecret, serviceId))) return 1;

    writeSetupFile(merchantSecret, serviceId);
    console.log(`Saved to ${shown(SETUP_FILE)} (only you can read it).`);
    pointOutLeftovers();
    printNextSteps();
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
