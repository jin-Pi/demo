// `yarn subscriptions:setup`: asks for the two settings the subscription processing job needs, checks them
// against the Subscription contract, and saves them to backend/.env (and, if you want, to the root .env that
// the Docker deployment reads). Nothing is saved if the check fails. Run it again any time to change them.

import fs from "fs";
import path from "path";
import readline from "readline";
import { SmartContract, PiSubscriptionError } from "pi-backend";

const BACKEND_ENV = path.resolve(__dirname, "../../.env");
const BACKEND_ENV_EXAMPLE = path.resolve(__dirname, "../../.env.example");
const DOCKER_ENV = path.resolve(__dirname, "../../../.env");

// Reads answers one line at a time. Works when typing and when the answers are piped in.
function createPrompter() {
  // No history, so the hidden secret can't be brought back with the Up arrow at the next question.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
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
  const source = fs.existsSync(file) ? file : BACKEND_ENV_EXAMPLE;
  let text = fs.existsSync(source) ? fs.readFileSync(source, "utf8") : "";
  for (const [key, value] of Object.entries(values)) {
    // Replace the first KEY= line and drop any later duplicate, which dotenv would otherwise read instead.
    let found = false;
    text = text.replace(new RegExp(`^${key}=.*(?:\n|$)`, "gm"), (match) => {
      if (found) return "";
      found = true;
      return `${key}=${value}${match.endsWith("\n") ? "\n" : ""}`;
    });
    if (!found) text += `${text && !text.endsWith("\n") ? "\n" : ""}${key}=${value}\n`;
  }
  // Tighten an existing .env before the secret goes in, so it is never readable by others, even briefly. (The
  // mode given to writeFileSync only applies to a new file.)
  if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, text, { mode: 0o600 });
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
      const preview = await SmartContract.Subscription.process(merchantSecret, serviceId, 0, 1, { mode: "simulate" });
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
        console.log("Docker only previews until you also set SUBSCRIPTION_PROCESS_MODE=submit there.");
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
