// `yarn subscriptions:setup`: asks for the two settings the subscription processing job needs, checks them
// against the Subscription contract, and saves them to backend/.env (and, if you want, to the root .env that
// the Docker deployment reads). Nothing is saved if the check fails. Run it again any time to change them.

import fs from "fs";
import path from "path";
import readline from "readline";
import dotenv from "dotenv";
import { SmartContract, PiSubscriptionError } from "pi-backend";

const BACKEND_ENV = path.resolve(__dirname, "../../.env");
const BACKEND_ENV_EXAMPLE = path.resolve(__dirname, "../../.env.example");
const REPOSITORY_ROOT = path.resolve(__dirname, "../../..");
const DOCKER_ENV = path.join(REPOSITORY_ROOT, ".env");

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

// Sets KEY=value in an env file, keeping every other line as it is. A new backend/.env starts from .env.example
// (the root .env is only ever updated, never created here).
function saveToEnvFile(file: string, values: Record<string, string>) {
  // A dangling symlink still exists. Let realpath fail instead of replacing the link with a regular file.
  const existing = fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  const destination = existing ? fs.realpathSync(file) : file;
  const relative = path.relative(REPOSITORY_ROOT, destination);
  const outsideRepo = path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`);
  // Git and Docker ignore files named .env. Following a link to another filename can expose the seed.
  if (!outsideRepo && path.basename(destination) !== ".env") {
    throw new Error(
      `Use a file named .env inside the repository or point ${path.relative(process.cwd(), file)} to a private file outside it.`,
    );
  }
  const source = existing ? destination : BACKEND_ENV_EXAMPLE;
  let text = fs.existsSync(source) ? fs.readFileSync(source, "utf8") : "";
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  text = text.slice(bom.length);
  // Recognize dotenv assignments, including quoted multiline values, so a line inside another setting's
  // value is left alone. Rewrite the first assignment for each target key and remove later duplicates.
  // Compose's names can also have brackets and any Unicode letter or digit (dotenv's are ASCII only).
  const isComposeEnv = file === DOCKER_ENV;
  const keyPattern = isComposeEnv ? new RegExp("[\\p{L}\\p{N}_.[\\]-]+", "u") : /[\w.-]+/;
  const valuePattern = /(?:[ \t]*=[ \t]*|:[ \t]+)(?:"(?:\\"|[^"])*"|'(?:\\'|[^'])*'|`(?:\\`|[^`])*`|[^#\r\n]*)[ \t]*(?:#[^\r\n]*)?(\r\n|\n|\r|$)/;
  const assignments = new RegExp(`${/^[ \t]*(?:export[ \t]+)?/.source}(${keyPattern.source})${valuePattern.source}`, "gmu");

  // Remove assignments whose names only Compose accepts from the text passed to dotenv,
  // where their multiline contents could otherwise be mistaken for top-level settings.
  const parse = (content: string) => dotenv.parse(isComposeEnv
    ? content.replace(assignments, (match, key: string) => /^[\w.-]+$/.test(key) ? match : "")
    : content);
  const before = parse(text);
  const remaining = new Map(Object.entries(values));
  text = text.replace(assignments, (match, key: string, newline: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return match;
    const value = remaining.get(key);
    remaining.delete(key);
    return value === undefined ? "" : `${key}=${value}${newline}`;
  });
  const newline = text.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  for (const key of Object.keys(values)) {
    const value = remaining.get(key);
    if (value !== undefined) {
      text += `${text && !/[\r\n]$/.test(text) ? newline : ""}${key}=${value}${newline}`;
    }
  }

  // A malformed file (for example a quote that is never closed) can pair quotes differently once a quoted old value
  // is replaced, folding the new seed into another setting's value. Save only what dotenv reads back as intended.
  const after = parse(text);
  const expected: Record<string, string> = { ...before, ...values };
  const keys = [...Object.keys(expected), ...Object.keys(after)];
  if (keys.some((key) => after[key] !== expected[key])) {
    throw new Error(
      `Couldn't update ${path.relative(process.cwd(), file)} safely (check it for an unclosed quote), so it wasn't ` +
        "changed. Fix it, or set PI_MERCHANT_SECRET and PI_SUBSCRIPTION_SERVICE_ID in it by hand.",
    );
  }

  // Write privately, then replace the file in one rename so a reader always sees a complete set of settings.
  const temporaryDirectory = fs.mkdtempSync(path.join(path.dirname(destination), ".env."));
  const temporaryFile = path.join(temporaryDirectory, ".env");
  try {
    fs.writeFileSync(temporaryFile, bom + text, { mode: 0o600 });
    fs.renameSync(temporaryFile, destination);
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const { ask, close } = createPrompter();
  try {
    console.log("Subscription processing setup. You need two things:");
    console.log("  - the secret seed (starts with S) of the wallet that owns your subscription service");
    console.log("  - the service's id\n");

    const merchantSecret = await ask("Merchant wallet secret seed (hidden): ", true);
    const serviceId = await ask("Subscription service id: ");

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

    const values = { PI_MERCHANT_SECRET: merchantSecret, PI_SUBSCRIPTION_SERVICE_ID: serviceId };
    saveToEnvFile(BACKEND_ENV, values);
    console.log(`Saved to ${path.relative(process.cwd(), BACKEND_ENV)}.`);

    // No answer counts as "no": the settings are already saved to backend/.env at this point.
    const answer = await ask("Also save them for the Docker deployment (root .env)? [y/N] ").catch(() => "");
    if (["y", "yes"].includes(answer.toLowerCase())) {
      const dockerEnv = path.relative(process.cwd(), DOCKER_ENV);
      if (fs.existsSync(DOCKER_ENV)) {
        saveToEnvFile(DOCKER_ENV, values);
        console.log(`Saved to ${dockerEnv}. Restart with: docker-compose up -d --build backend`);
        console.log("Set SUBSCRIPTION_PROCESS_MODE=simulate for a preview, or submit to collect renewals.");
      } else {
        // The Docker deployment needs the rest of the root .env too (database, session secret, URLs).
        console.log(
          `There's no ${dockerEnv} yet. Create it from .env.example (see doc/deployment.md), then run this again.`,
        );
      }
    }

    console.log("\nNext:");
    console.log("  yarn subscriptions:preview   see what would be charged (spends nothing)");
    console.log("  yarn subscriptions:start     start collecting renewals on a schedule (Ctrl-C to stop)");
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
