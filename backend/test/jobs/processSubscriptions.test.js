// Tests for the subscription processing job (src/jobs), run against the built code with a fake pi-backend.
// Run with `yarn test:jobs` (it builds first). Each case runs in its own temporary folder, so your .env files are
// never read or written.
const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BACKEND = path.resolve(__dirname, "../..");
const FAKE = path.join(__dirname, "fakePiBackend.js");
const SECRET = "S" + "A".repeat(55);

// A copy of build/ in a temporary backend folder (setup writes ../../.env relative to the built file). Every
// sandbox is removed once all the tests have run.
const sandboxes = [];
after(() => sandboxes.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subscription-job-"));
  sandboxes.push(dir);
  fs.cpSync(path.join(BACKEND, "build"), path.join(dir, "backend", "build"), { recursive: true });
  fs.symlinkSync(path.join(BACKEND, "node_modules"), path.join(dir, "backend", "node_modules"));
  return dir;
}

// Runs a built job script in a sandbox with the fake pi-backend. Resolves when it exits. It's stopped after
// stopAfterMs, or with SIGTERM as soon as its output (stdout or stderr) contains stopWhen (a string, or a list of
// strings: one SIGTERM for each, the first time it appears). prepare(dir) can set up files first. A run that hangs is stopped after
// 30 s, so it fails the test instead of blocking the suite.
function run(script, { args = [], env = {}, input, stopAfterMs = 30_000, stopWhen = [], prepare } = {}) {
  const pending = [stopWhen].flat();
  const dir = sandbox();
  prepare?.(dir);
  const child = spawn(process.execPath, ["-r", FAKE, path.join(dir, "backend/build/jobs", script), ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH, PI_MERCHANT_SECRET: SECRET, PI_SUBSCRIPTION_SERVICE_ID: "7", ...env },
  });
  let out = "";
  const onOutput = (chunk) => {
    out += chunk;
    while (pending.length > 0 && out.includes(pending[0])) {
      pending.shift();
      child.kill();
    }
  };
  child.stdout.on("data", onOutput);
  child.stderr.on("data", onOutput);
  child.stdin.end(input);
  const timer = setTimeout(() => child.kill(), stopAfterMs);
  return new Promise((resolve) =>
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ dir, code, out, count: (text) => out.split(text).length - 1 });
    }),
  );
}

const job = (steps, options = {}) =>
  run("processSubscriptions.js", { ...options, env: { FAKE_STEPS: JSON.stringify(steps), ...options.env } });

describe("processSubscriptions: what happens when a batch fails", { concurrency: true }, () => {
  it("charges every batch and exits 0", async () => {
    const r = await job({});
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /charged 2, failed 0, skipped 38 of 40 subscription\(s\); 0 batch\(es\) failed/);
  });

  for (const failure of [
    "transaction_failed",
    "transaction_rejected",
    "rpc_error",
  ]) {
    it(`retries a batch once after ${failure}, which can't have charged anyone`, async () => {
      const r = await job({ 0: [failure, "ok"] });
      assert.equal(r.code, 0, r.out);
      assert.equal(r.count("FAKE submit 0"), 2);
      assert.equal(r.count("retrying in 5s"), 1);
    });

    it(`doesn't retry after ${failure} when pi-backend already retried (firstAttempt), and moves on`, async () => {
      const r = await job({ 0: [`retried/${failure}`] });
      assert.equal(r.code, 1);
      assert.equal(r.count("FAKE submit 0"), 1);
      assert.equal(r.count("retrying in"), 0);
      assert.match(r.out, /not retried here: pi-backend already retried it/);
      assert.equal(r.count("FAKE submit 20 ok"), 1);
    });
  }

  it("logs the first attempt's txid when pi-backend's own retry succeeded, since its fee was paid too", async () => {
    const r = await job({ 0: ["retried/ok"] });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE submit 0"), 1);
    assert.match(r.out, /\[0, 20\) charged 1, .*txid tx0-1, ledger 1; pi-backend retried it: first attempt tx0-1-first failed/);
  });

  it("retries only once, then moves on to the next batch and exits 1", async () => {
    const r = await job({ 0: ["transaction_rejected", "transaction_rejected"] });
    assert.equal(r.code, 1);
    assert.equal(r.count("FAKE submit 0"), 2);
    assert.equal(r.count("FAKE submit 20 ok"), 1);
    assert.match(r.out, /1 batch\(es\) failed/);
  });

  for (const failure of [
    "transaction_not_confirmed:TIMEOUT",
    "transaction_not_confirmed:NOT_FOUND",
    "retried/transaction_not_confirmed:NOT_FOUND",
    "unexpected_response",
  ]) {
    it(`stops the run without sending again after ${failure}, which may have landed`, async () => {
      const r = await job({ 0: [failure] });
      assert.equal(r.code, 1);
      assert.equal(r.count("FAKE submit"), 1);
      assert.match(r.out, /FAILED: .* \| txid tx0-1/);
      assert.match(r.out, /Stopping this run/);
    });
  }

  it("skips a batch the contract refuses, without retrying", async () => {
    const r = await job({ 0: ["simulation_failed"] });
    assert.equal(r.code, 1);
    assert.equal(r.count("FAKE submit 0"), 1);
    assert.equal(r.count("FAKE submit 20 ok"), 1);
  });

  it("doesn't send a batch with nothing due, so it pays no fee", async () => {
    const r = await job({}, { env: { FAKE_NOTHING_DUE: "[20]" } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE simulate 20"), 1);
    assert.equal(r.count("FAKE submit 20"), 0);
    assert.match(r.out, /\[20, 40\) nothing due: skipped 20 \(not sent, no fee\)/);
    assert.match(r.out, /charged 1, failed 0, skipped 39 of 40/);
  });

  it("submits a batch that only disables auto-renew on a failed charge", async () => {
    const r = await job({}, { env: { FAKE_TOTAL: "1", FAKE_FAILED_CHARGE: "[0]" } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE submit 0 ok"), 1);
    assert.match(r.out, /charged 0, failed 1, skipped 0 \(txid tx0-1/);
  });

  it("pages up to each batch's latest total, so a subscription added during the run is reached", async () => {
    const r = await job({}, { env: { FAKE_TOTAL: "40", FAKE_TOTAL_LATER: "41" } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE submit 40 ok"), 1);
    assert.match(r.out, /charged 3, failed 0, skipped 38 of 41/);
  });

  it("logs the requested range when a batch grows after the initial count", async () => {
    const r = await job({}, { env: { FAKE_TOTAL: "19", FAKE_TOTAL_LATER: "20" } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /\[0, 20\) charged 1, failed 0, skipped 19/);
  });

  it("retries counting the subscriptions once after an RPC error", async () => {
    const r = await job({}, { env: { FAKE_COUNT_STEPS: JSON.stringify(["rpc_error", "ok"]) } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE count"), 2);
    assert.match(r.out, /0 batch\(es\) failed/);
  });

  it("fails the run when the subscriptions can't be counted (e.g. a service the wallet doesn't own)", async () => {
    const r = await job({}, { env: { FAKE_COUNT_STEPS: JSON.stringify(["simulation_failed"]) } });
    assert.equal(r.code, 1);
    assert.equal(r.count("FAKE count"), 1);
    assert.equal(r.count("FAKE simulate"), 0);
    assert.equal(r.count("FAKE submit"), 0);
  });

  // The first batch is a batch like any other: its failing simulation can't keep the run from the batches after it.
  for (const failure of ["state_archived", "simulation_failed"]) {
    it(`skips a first batch whose simulation fails with ${failure} and still runs the rest`, async () => {
      const r = await job({}, { env: { FAKE_PREVIEW_STEPS: JSON.stringify([failure, "ok"]), FAKE_TOTAL: "40" } });
      assert.equal(r.code, 1);
      assert.match(r.out, new RegExp(`\\[0, 20\\) FAILED: ${failure}`));
      assert.equal(r.count("FAKE submit 0"), 0);
      assert.equal(r.count("FAKE submit 20 ok"), 1);
      assert.match(r.out, /charged 1, failed 0, skipped 19 of 40 subscription\(s\); 1 batch\(es\) failed/);
    });
  }

  it("retries a first batch whose simulation hit an RPC error, like any other batch", async () => {
    const r = await job({}, { env: { FAKE_PREVIEW_STEPS: JSON.stringify(["rpc_error", "ok", "ok"]) } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE simulate 0"), 2);
    assert.equal(r.count("retrying in 5s"), 1);
    assert.equal(r.count("FAKE submit 0 ok"), 1);
  });
});

describe("processSubscriptions: modes and settings", { concurrency: true }, () => {
  it("--simulate counts the subscriptions, previews every batch once, and sends nothing", async () => {
    const r = await job({}, { args: ["--simulate"] });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE count"), 1);
    assert.equal(r.count("FAKE simulate"), 2);
    assert.equal(r.count("FAKE submit"), 0);
    assert.match(r.out, /would charge 2, failed 0, skipped 38 of 40/);
  });

  it("refuses to run without the merchant secret and service id", async () => {
    const r = await job({}, { env: { PI_MERCHANT_SECRET: "", PI_SUBSCRIPTION_SERVICE_ID: "" } });
    assert.equal(r.code, 1);
    assert.match(r.out, /Missing PI_MERCHANT_SECRET and PI_SUBSCRIPTION_SERVICE_ID/);
    assert.equal(r.count("FAKE"), 0);
  });

  it("uses simulate mode from the environment and honors --simulate over submit", async () => {
    for (const [mode, args] of [["simulate", []], ["submit", ["--simulate"]]]) {
      const r = await job({}, { args, env: { SUBSCRIPTION_PROCESS_MODE: mode } });
      assert.equal(r.code, 0, r.out);
      assert.equal(r.count("FAKE submit"), 0);
      assert.match(r.out, /would charge 2/);
    }
  });

  for (const every of ["", "0", "0.5", "35792"]) {
    it(`refuses --every ${JSON.stringify(every)} (a whole number of minutes from 1 to 35791)`, async () => {
      const r = await job({}, { args: ["--every", every] });
      assert.equal(r.code, 1);
      assert.match(r.out, /--every must be a whole number from 1 to 35791/);
    });
  }

  it("ignores the interval setting when it runs once", async () => {
    const r = await job({}, { args: ["--simulate"], env: { SUBSCRIPTION_PROCESS_EVERY_MINUTES: "50000" } });
    assert.equal(r.code, 0, r.out);
  });

  for (const [name, value, message] of [
    ["PI_MERCHANT_SECRET", "SBAD", /PI_MERCHANT_SECRET must be a secret seed/],
    ["PI_SUBSCRIPTION_SERVICE_ID", "abc", /PI_SUBSCRIPTION_SERVICE_ID must be a whole number/],
  ]) {
    it(`stops right away, even with --start, when ${name} is malformed`, async () => {
      const r = await job({}, { args: ["--start"], env: { [name]: value } });
      assert.equal(r.code, 1);
      assert.match(r.out, message);
      assert.equal(r.count("FAKE"), 0);
    });
  }

  it("keeps a seed pasted into another setting out of validation logs", async () => {
    for (const name of [
      "PI_SUBSCRIPTION_SERVICE_ID",
      "SUBSCRIPTION_PROCESS_MODE",
      "SUBSCRIPTION_PROCESS_BATCH_SIZE",
      "SUBSCRIPTION_PROCESS_EVERY_MINUTES",
    ]) {
      const r = await job({}, { args: ["--start"], env: { [name]: SECRET } });
      assert.equal(r.code, 1);
      assert.match(r.out, new RegExp(`${name} must be`));
      assert.ok(!r.out.includes(SECRET), `${name} value was logged`);
      assert.equal(r.count("FAKE"), 0);
    }
  });

  for (const code of ["invalid_merchant_secret", "invalid_service_id"]) {
    it(`exits a scheduled job when the SDK reports ${code}`, async () => {
      const r = await job({}, {
        args: ["--start"],
        env: { FAKE_COUNT_STEPS: JSON.stringify([code]) },
        stopWhen: "RUN FAILED",
      });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, new RegExp(`FAILED: ${code}`));
      assert.doesNotMatch(r.out, /Next run in/);
    });
  }

  for (const value of ["1e1", "0x14", "4294967296"]) {
    it(`refuses SUBSCRIPTION_PROCESS_EVERY_MINUTES / BATCH_SIZE written as ${value}`, async () => {
      for (const name of ["SUBSCRIPTION_PROCESS_EVERY_MINUTES", "SUBSCRIPTION_PROCESS_BATCH_SIZE"]) {
        const r = await job({}, { args: ["--start"], env: { [name]: value } });
        assert.equal(r.code, 1, `${name}=${value}: ${r.out}`);
        assert.match(r.out, new RegExp(`${name} must be a whole number`));
      }
    });
  }

  it("when stopped mid-send, waits for that batch, logs its txid, then stops", async () => {
    // Stopped while the first submit is waiting on the (slow) fake.
    const r = await job({}, { env: { FAKE_DELAY_MS: "1000" }, stopWhen: "FAKE submit 0" });
    assert.equal(r.code, 143, r.out);
    assert.match(r.out, /SIGTERM: waiting for batch \[0, 20\) to finish/);
    assert.match(r.out, /\[0, 20\) charged 1, .*txid tx0-1/);
    assert.match(r.out, /Stopped by SIGTERM after that batch\./);
    assert.equal(r.count("FAKE submit 20"), 0);
  });

  it("drains a busy stdout pipe before exiting, including after a graceful stop", async () => {
    for (const stopWhen of [[], "FAKE submit 0"]) {
      const r = await job({}, {
        env: { FAKE_TOTAL: "1", FAKE_DELAY_MS: "100", FAKE_OUTPUT_BYTES: "1000000" },
        stopWhen,
      });
      assert.equal(r.code, stopWhen.length ? 143 : 0);
      assert.match(r.out, /txid tx0-1/);
      assert.match(r.out, stopWhen.length ? /Stopped by SIGTERM after that batch/ : /Done in/);
    }
  });

  it("flushes the previous transaction hash when stopped during the next preview", async () => {
    const r = await job({}, {
      env: { NODE_OPTIONS: "--require ./slow-log.js", FAKE_DELAY_MS: "100" },
      prepare: (dir) => fs.writeFileSync(path.join(dir, "slow-log.js"), `
        const log = console.log;
        console.log = (message) => {
          if (message.includes("txid tx0-1")) process.stdout.cork();
          log(message);
          if (message.startsWith("FAKE simulate 20 ")) {
            process.kill(process.pid, "SIGTERM");
            setTimeout(() => process.stdout.uncork(), 500);
          }
        };
      `),
    });
    assert.equal(r.code, 143, r.out);
    assert.match(r.out, /txid tx0-1/);
    assert.equal(r.count("FAKE submit 20"), 0);
  });

  it("a second signal stops it right away, saying which batch was in flight", async () => {
    const r = await job({}, { env: { FAKE_DELAY_MS: "1000" }, stopWhen: ["FAKE submit 0", "waiting for batch"] });
    assert.equal(r.code, 143, r.out);
    assert.match(r.out, /Stopped during batch \[0, 20\) without waiting for it: its transaction may still land\./);
    assert.doesNotMatch(r.out, /txid tx0-1/);
  });

  it("--start reports a failed run on its own RUN FAILED line, then keeps going", async () => {
    const r = await job(
      { 0: ["simulation_failed"] },
      { args: ["--start"], env: { SUBSCRIPTION_PROCESS_EVERY_MINUTES: "35791" }, stopWhen: "RUN FAILED" },
    );
    assert.match(r.out, /RUN FAILED: some batches failed \(see above\)\. Next run in 35791 minute\(s\)\./);
    // Still running, waiting for the next run, when stopped (SIGTERM then exits with 143).
    assert.equal(r.code, 143, r.out);
  });

  it("refuses a batch size that isn't a whole number", async () => {
    const r = await job({}, { env: { SUBSCRIPTION_PROCESS_BATCH_SIZE: "2.5" } });
    assert.equal(r.code, 1);
    assert.match(r.out, /SUBSCRIPTION_PROCESS_BATCH_SIZE must be a whole number/);
  });

  it("--start runs right away, then waits for the next run", async () => {
    const r = await job(
      {},
      {
        args: ["--start", "--simulate"],
        env: { SUBSCRIPTION_PROCESS_EVERY_MINUTES: "35791" },
        stopWhen: "Done in",
      },
    );
    assert.match(r.out, /Running every 35791 minute\(s\)/);
    assert.equal(r.count("Done in"), 1, "one run, then waiting");
    // Still running, waiting for the next run, when stopped (SIGTERM then exits with 143).
    assert.equal(r.code, 143, r.out);
  });
});

describe("setupSubscriptionProcessing", { concurrency: true }, () => {
  // The fake check takes a moment, like the real one: piped input has ended by the time the last question is asked.
  const setup = (answers, env, prepare) =>
    run("setupSubscriptionProcessing.js", {
      input: answers.join("\n") + "\n",
      env: { FAKE_DELAY_MS: "300", ...env },
      prepare,
    });
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

  it("checks the values, then saves them to backend/.env and, when asked, the root .env, both mode 600", async () => {
    const r = await setup([SECRET, "42", "y"], { PI_MERCHANT_SECRET: "", PI_SUBSCRIPTION_SERVICE_ID: "" }, (dir) => {
      fs.writeFileSync(path.join(dir, ".env"), "MONGODB_PASSWORD=x\n");
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE count ok"), 1);
    assert.equal(r.count("FAKE simulate"), 0);
    assert.equal(r.count("FAKE submit"), 0);
    for (const file of [path.join(r.dir, "backend/.env"), path.join(r.dir, ".env")]) {
      assert.match(read(file), new RegExp(`^PI_MERCHANT_SECRET=${SECRET}$`, "m"));
      assert.match(read(file), /^PI_SUBSCRIPTION_SERVICE_ID=42$/m);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
    assert.ok(!r.out.includes(SECRET), "the secret is never printed");
  });

  it("replaces a key that appears twice, so the old value can't win", async () => {
    const r = await setup([SECRET, "42", "n"], {}, (dir) => {
      fs.writeFileSync(
        path.join(dir, "backend/.env"),
        "PI_SUBSCRIPTION_SERVICE_ID=1\nPORT=8000\nPI_SUBSCRIPTION_SERVICE_ID=1\n",
      );
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(
      read(path.join(r.dir, "backend/.env")),
      `PI_SUBSCRIPTION_SERVICE_ID=42\nPORT=8000\nPI_MERCHANT_SECRET=${SECRET}\n`,
    );
  });

  it("preserves a UTF-8 BOM and unrelated multiline values while updating dotenv assignments", async () => {
    const unrelated = "\uFEFFMESSAGE='first line\r\nPI_MERCHANT_SECRET=keep this text\r\nlast line'\r\n";
    const r = await setup([SECRET, "42", "y"], {}, (dir) => {
      const original = unrelated + [
        "  export PI_SUBSCRIPTION_SERVICE_ID = '1' # old id",
        "PI_MERCHANT_SECRET = \"old\r\nseed\"",
        "PI_SUBSCRIPTION_SERVICE_ID = 10",
        "export PI_MERCHANT_SECRET='older'",
        "PORT=8000",
        "",
      ].join("\r\n");
      for (const file of [".env", "backend/.env"]) fs.writeFileSync(path.join(dir, file), original);
    });
    assert.equal(r.code, 0, r.out);
    const expected = unrelated + `PI_SUBSCRIPTION_SERVICE_ID=42\r\nPI_MERCHANT_SECRET=${SECRET}\r\nPORT=8000\r\n`;
    for (const file of [".env", "backend/.env"]) {
      assert.equal(read(path.join(r.dir, file)), expected);
    }
  });

  it("keeps the new seed out of multiline Compose settings whose names dotenv doesn't accept", async () => {
    // Compose's names can have brackets and any Unicode letter or digit; the dotenv package's can't.
    for (const [name, existing] of ["LABELS[shop]", "NOTÉ", "店名"].flatMap((n) => [[n, ""], [n, "PI_MERCHANT_SECRET=old\n"]])) {
      const unrelated = `${name}='first line\nPI_MERCHANT_SECRET=keep this text\nlast line'\n`;
      const r = await setup([SECRET, "42", "y"], {}, (dir) => {
        fs.writeFileSync(path.join(dir, ".env"), existing + unrelated);
      });
      assert.equal(r.code, 0, r.out);
      const seed = `PI_MERCHANT_SECRET=${SECRET}\n`;
      const expected = (existing ? seed + unrelated : unrelated + seed) + "PI_SUBSCRIPTION_SERVICE_ID=42\n";
      assert.equal(read(path.join(r.dir, ".env")), expected);
    }
  });

  it("preserves Compose multiline values with alternate separators, whitespace and same-line assignments", async () => {
    const headers = [
      "MONGODB_PASSWORD:",
      "\u00a0MONGODB_PASSWORD=",
      "MONGODB_PASSWORD=\u00a0",
      "FIRST='ok' MONGODB_PASSWORD=",
    ];
    for (const header of headers) {
      const unrelated = `${header}'first line\nPI_MERCHANT_SECRET=keep this text\nlast line'\n`;
      const r = await setup([SECRET, "42", "y"], {}, (dir) => {
        fs.writeFileSync(path.join(dir, ".env"), unrelated);
      });
      assert.equal(r.code, 0, r.out);
      assert.equal(
        read(path.join(r.dir, ".env")),
        unrelated + `PI_MERCHANT_SECRET=${SECRET}\nPI_SUBSCRIPTION_SERVICE_ID=42\n`,
      );
    }
  });

  it("updates a quoted Compose key without consuming a following same-line assignment", async () => {
    const r = await setup([SECRET, "42", "y"], {}, (dir) => {
      fs.writeFileSync(path.join(dir, ".env"), "PI_MERCHANT_SECRET='old' PORT=8000\n");
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(
      read(path.join(r.dir, ".env")),
      `PI_MERCHANT_SECRET=${SECRET}\n PORT=8000\nPI_SUBSCRIPTION_SERVICE_ID=42\n`,
    );
  });

  it("leaves an unclosed Compose value and its contents untouched", async () => {
    const original = "MONGODB_PASSWORD: 'first line\nPI_MERCHANT_SECRET=keep this text\n";
    const r = await setup([SECRET, "42", "y"], {}, (dir) => {
      fs.writeFileSync(path.join(dir, ".env"), original);
    });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Couldn't update \S*\.env safely/);
    assert.equal(read(path.join(r.dir, ".env")), original);
    assert.ok(!r.out.includes(SECRET), "the secret is never printed");
  });

  it("refuses to save when an unclosed quote would fold the new seed into another setting", async () => {
    // dotenv reads SHOP_NAME as `"Bob's shop` here. With the quoted old seed replaced, its quote would close on
    // NOTE's instead, and SHOP_NAME would take in the new seed while PI_MERCHANT_SECRET disappeared.
    const original = `SHOP_NAME="Bob's shop\nPI_MERCHANT_SECRET="SOLD"\nNOTE=5"\n`;
    const r = await setup([SECRET, "42", "n"], {}, (dir) => {
      fs.writeFileSync(path.join(dir, "backend/.env"), original);
    });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Couldn't update \S*\.env safely/);
    assert.equal(read(path.join(r.dir, "backend/.env")), original);
    assert.ok(!r.out.includes(SECRET), "the secret is never printed");
  });

  it("disables terminal echo for the seed even when stdout is piped", async () => {
    const r = await setup([SECRET, "42", "n"], { NODE_OPTIONS: "--require ./terminal-stdin.js" }, (dir) => {
      // Model a TTY input without needing a platform-specific command to allocate a pseudo-terminal.
      fs.writeFileSync(path.join(dir, "terminal-stdin.js"), `
        process.stdin.isTTY = true;
        process.stdin.setRawMode = (enabled) => console.error(enabled ? "raw mode on" : "raw mode off");
      `);
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /raw mode on/);
    assert.match(r.out, /raw mode off/);
    assert.ok(!r.out.includes(SECRET), "the secret is never printed");
  });

  it("replaces the file atomically and preserves a symlink to it", async () => {
    const r = await setup([SECRET, "42", "n"], {}, (dir) => {
      fs.mkdirSync(path.join(dir, "backend/private"));
      fs.writeFileSync(path.join(dir, "backend/private/.env"), "PORT=8000\n");
      fs.linkSync(path.join(dir, "backend/private/.env"), path.join(dir, "original"));
      fs.symlinkSync("private/.env", path.join(dir, "backend/.env"));
    });
    assert.equal(r.code, 0, r.out);
    assert.ok(fs.lstatSync(path.join(r.dir, "backend/.env")).isSymbolicLink());
    assert.equal(read(path.join(r.dir, "original")), "PORT=8000\n");
    assert.equal(read(path.join(r.dir, "backend/private/.env")), `PORT=8000\nPI_MERCHANT_SECRET=${SECRET}\nPI_SUBSCRIPTION_SERVICE_ID=42\n`);
  });

  it("refuses to save through a symlink to a repository file with a public name", async () => {
    const r = await setup([SECRET, "42", "n"], {}, (dir) => {
      fs.writeFileSync(path.join(dir, "backend/settings"), "PORT=8000\n");
      fs.symlinkSync("settings", path.join(dir, "backend/.env"));
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /Use a file named \.env/);
    assert.equal(read(path.join(r.dir, "backend/settings")), "PORT=8000\n");
    assert.ok(fs.lstatSync(path.join(r.dir, "backend/.env")).isSymbolicLink());
  });

  it("leaves a dangling backend .env symlink in place", async () => {
    const r = await setup([SECRET, "42", "n"], {}, (dir) => {
      fs.symlinkSync("missing/.env", path.join(dir, "backend/.env"));
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /backend[/\\]\.env/);
    assert.equal(fs.readlinkSync(path.join(r.dir, "backend/.env")), "missing/.env");
  });

  it("cancels without writing settings when Ctrl-C is pressed during the ownership check", async () => {
    const r = await setup([SECRET, "42"], { NODE_OPTIONS: "--require ./interrupt-check.js" }, (dir) => {
      fs.writeFileSync(path.join(dir, "backend/.env"), "PORT=8000\n");
      fs.writeFileSync(path.join(dir, "interrupt-check.js"), `
        process.stdin.isTTY = true;
        process.stdin.setRawMode = () => {};
        const log = console.log;
        console.log = (message) => {
          log(message);
          if (message === "FAKE count ok") {
            process.stdin.emit("keypress", "\\x03", { ctrl: true, name: "c" });
          }
        };
      `);
    });
    assert.match(r.out, /FAKE count ok/);
    assert.equal(r.code, 130, r.out);
    assert.equal(read(path.join(r.dir, "backend/.env")), "PORT=8000\n");
  });

  it("keeps the other lines of an existing .env and tightens its permissions to 600", async () => {
    const r = await setup([SECRET, "42", "n"], {}, (dir) => {
      fs.writeFileSync(path.join(dir, "backend/.env"), "PORT=8000\nPI_SUBSCRIPTION_SERVICE_ID=1\n", { mode: 0o644 });
    });
    assert.equal(r.code, 0, r.out);
    const file = path.join(r.dir, "backend/.env");
    assert.equal(read(file), `PORT=8000\nPI_SUBSCRIPTION_SERVICE_ID=42\nPI_MERCHANT_SECRET=${SECRET}\n`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it("doesn't create a root .env that would have nothing but these two settings", async () => {
    const r = await setup([SECRET, "42", "y"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /There's no \S*\.env yet\. Create it from \.env\.example/);
    assert.equal(read(path.join(r.dir, ".env")), null);
    assert.ok(read(path.join(r.dir, "backend/.env")));
  });

  it("saves only backend/.env when the input ends before the last answer", async () => {
    const r = await setup([SECRET, "42"]);
    assert.equal(r.code, 0, r.out);
    assert.ok(read(path.join(r.dir, "backend/.env")));
    assert.equal(read(path.join(r.dir, ".env")), null);
  });

  it("saves nothing when the check fails", async () => {
    const r = await setup([SECRET, "42", "y"], { FAKE_COUNT_STEPS: JSON.stringify(["simulation_failed"]) });
    assert.equal(r.code, 1);
    assert.match(r.out, /Not saved/);
    assert.equal(read(path.join(r.dir, "backend/.env")), null);
  });

  it("saves nothing when the input ends early", async () => {
    const r = await setup([SECRET]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Setup cancelled/);
    assert.equal(read(path.join(r.dir, "backend/.env")), null);
  });
});

describe("settings file", () => {
  it("reads backend/.env (where setup saves) even when started from another folder", async () => {
    const r = await job(
      {},
      {
        args: ["--simulate"],
        env: { PI_MERCHANT_SECRET: undefined, PI_SUBSCRIPTION_SERVICE_ID: undefined },
        prepare: (dir) =>
          fs.writeFileSync(
            path.join(dir, "backend/.env"),
            `PI_MERCHANT_SECRET=${SECRET}\nPI_SUBSCRIPTION_SERVICE_ID=99\n`,
          ),
      },
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Processing service 99/);
  });
});

describe("Docker: docker/processes.config.js", () => {
  const apps = (env) => {
    const config = path.join(BACKEND, "docker/processes.config.js");
    const script = `console.log(JSON.stringify(require(${JSON.stringify(config)}).apps))`;
    const result = require("node:child_process").spawnSync(process.execPath, ["-e", script], {
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
    });
    return JSON.parse(result.stdout);
  };

  it("runs the job's own loop (--start) when both settings are set, so runs never overlap", () => {
    const job = apps({ PI_SUBSCRIPTION_SERVICE_ID: "7", PI_MERCHANT_SECRET: SECRET }).find(
      (app) => app.name === "process-subscriptions",
    );
    assert.equal(job.args, "--start");
    assert.equal(job.cron_restart, undefined);
    // Long enough for a batch being sent to finish when the container stops (about 221 s at most, see the config),
    // and docker-compose.yml waits longer still, so Docker doesn't kill PM2 before PM2 gives up on the job.
    assert.ok(job.kill_timeout >= 240_000, `kill_timeout ${job.kill_timeout}`);
    const compose = fs.readFileSync(path.join(BACKEND, "../docker-compose.yml"), "utf8");
    const grace = Number(compose.match(/^\s*stop_grace_period: (\d+)s$/m)?.[1]);
    assert.ok(grace * 1000 > job.kill_timeout, `stop_grace_period ${grace}s`);
  });

  it("requires an explicit submit mode to enable Docker submissions", () => {
    for (const [configured, expected] of [[undefined, "simulate"], [" ", "simulate"], [" submit ", "submit"]]) {
      const job = apps({
        PI_SUBSCRIPTION_SERVICE_ID: "7",
        PI_MERCHANT_SECRET: SECRET,
        SUBSCRIPTION_PROCESS_MODE: configured,
      }).find((app) => app.name === "process-subscriptions");
      assert.equal(job.env.SUBSCRIPTION_PROCESS_MODE, expected);
    }
  });

  for (const env of [
    {},
    { PI_SUBSCRIPTION_SERVICE_ID: "7" },
    { PI_SUBSCRIPTION_SERVICE_ID: " ", PI_MERCHANT_SECRET: SECRET },
  ]) {
    it(`leaves the job out without both settings: ${JSON.stringify(env)}`, () => {
      assert.deepEqual(
        apps(env).map((app) => app.name),
        ["demoapp-backend"],
      );
    });
  }
});
