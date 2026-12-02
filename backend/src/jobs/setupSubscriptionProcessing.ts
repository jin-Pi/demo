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

// Scan Compose assignments in order. A quoted value can span lines or end before another assignment
// on the same line. Never restart inside a statement we could not parse.
function rewriteComposeEnv(
  text: string,
  replace: (match: string, key: string, newline: string) => string,
  newline: string,
  unsafeUpdate: () => Error,
): string {
  const trivia = new RegExp(String.raw`(?:\p{White_Space}+|#[^\n]*)+`, "uy");
  const key = String.raw`(?:export[ \t\f\r][ \t\v\f\r\u0085\u00a0]*)?([\p{L}\p{N}_.[\]-]+)`;
  const space = /(?:[ \t\v\f\u0085\u00a0]|\r(?!\n))*/;
  const value = /(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|(?!["'\t\v\f\r \u0085\u00a0])[^\n]*?(?=\r?\n|$)|(?=\r?\n|$))/;
  const endOfLine = /[ \t\v\f\u0085\u00a0]*(?:#[^\n]*?(?=\r?\n|$))?(\r?\n|$)/;
  const assignment = new RegExp(
    key + space.source + "(?:[=:]" + space.source + value.source + "(?:" + endOfLine.source + ")?|(?=\\r?\\n|$))",
    "uy",
  );

  let result = "";
  for (let offset = 0; offset < text.length;) {
    trivia.lastIndex = offset;
    const leading = trivia.exec(text);
    let indent = "";
    if (leading) {
      offset = trivia.lastIndex;
      if (offset === text.length) return result + leading[0];
      indent = leading[0].match(/[ \t]*$/)?.[0] ?? "";
      result += leading[0].slice(0, leading[0].length - indent.length);
    }
    assignment.lastIndex = offset;
    const match = assignment.exec(text);
    if (!match) throw unsafeUpdate();
    // Insert a line break if an unquoted replacement would absorb the next assignment.
    result += replace(indent + match[0], match[1], match[2] ?? newline);
    offset = assignment.lastIndex;
  }
  return result;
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
  const isComposeEnv = file === DOCKER_ENV;
  const keyPattern = /[\w.-]+/;
  const valuePattern = /(?:[ \t]*=[ \t]*|:[ \t]+)(?:"(?:\\"|[^"])*"|'(?:\\'|[^'])*'|`(?:\\`|[^`])*`|[^#\r\n]*)[ \t]*(?:#[^\r\n]*)?(\r\n|\n|\r|$)/;
  const assignments = new RegExp(`${/^[ \t]*(?:export[ \t]+)?/.source}(${keyPattern.source})${valuePattern.source}`, "gmu");

  const unsafeUpdate = () => new Error(
    `Couldn't update ${path.relative(process.cwd(), file)} safely (check its dotenv syntax), so it wasn't ` +
      "changed. Fix it, or set PI_MERCHANT_SECRET and PI_SUBSCRIPTION_SERVICE_ID in it by hand.",
  );
  const before = isComposeEnv ? undefined : dotenv.parse(text);
  const newline = text.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  const remaining = new Map(Object.entries(values));
  const replace = (match: string, key: string, ending: string) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return match;
    const value = remaining.get(key);
    remaining.delete(key);
    return value === undefined ? "" : `${key}=${value}${ending}`;
  };
  text = isComposeEnv ? rewriteComposeEnv(text, replace, newline, unsafeUpdate) : text.replace(assignments, replace);
  for (const key of Object.keys(values)) {
    const value = remaining.get(key);
    if (value !== undefined) {
      text += `${text && !/[\r\n]$/.test(text) ? newline : ""}${key}=${value}${newline}`;
    }
  }

  // A malformed file (for example a quote that is never closed) can pair quotes differently once a quoted old value
  // is replaced, folding the new seed into another setting's value. Save only what dotenv reads back as intended.
  if (before) {
    const after = dotenv.parse(text);
    const expected: Record<string, string> = { ...before, ...values };
    const keys = [...Object.keys(expected), ...Object.keys(after)];
    if (keys.some((key) => after[key] !== expected[key])) throw unsafeUpdate();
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
