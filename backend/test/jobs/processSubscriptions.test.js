// Tests for the subscription processing job (src/jobs), run against the built code with a fake pi-backend.
// Run with `yarn test:jobs` (it builds first). Each case runs in its own temporary folder, so your .env files are
// never read or written.
const { after, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BACKEND = path.resolve(__dirname, "../..");
const FAKE = path.join(__dirname, "fakePiBackend.js");
const SECRET = "S" + "A".repeat(55);

function createSettingsPipe(dir) {
  const folder = path.join(dir, "backend/.subscriptions");
  fs.mkdirSync(folder);
  const file = path.join(folder, "settings.env");
  execFileSync("mkfifo", [file]);
  return file;
}

// A copy of build/ in a temporary backend folder (setup writes ../../.subscriptions/settings.env relative to the
// built file). Every sandbox is removed once all the tests have run.
const sandboxes = [];
after(() => sandboxes.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subscription-job-"));
  sandboxes.push(dir);
  fs.cpSync(path.join(BACKEND, "build"), path.join(dir, "backend", "build"), { recursive: true });
  fs.symlinkSync(path.join(BACKEND, "node_modules"), path.join(dir, "backend", "node_modules"));
  return dir;
}

// Runs a built job script in a sandbox with the fake pi-backend. Resolves when it exits. Sends SIGTERM when its
// output (stdout or stderr) contains stopWhen (a string or a list of strings, with one signal per match).
// prepare(dir) can set up files first. A hard timeout still ends the test if the child is stuck in a synchronous read.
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
  const timer = setTimeout(() => child.kill("SIGKILL"), stopAfterMs);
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

  for (const failure of ["transaction_rejected", "rpc_error"]) {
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

describe("processSubscriptions: splitting a batch that failed on chain", { concurrency: true }, () => {
  // 20 subscriptions, all due, in one batch of 20. The one at offset 7 fails any transaction that includes it, as a
  // subscriber whose balance Pi's RPC and the network judge differently does.
  const oneBad = { FAKE_TOTAL: "20", FAKE_EVERY_DUE: "1", FAKE_BAD: "[7]" };

  for (const retried of ["0", "1"]) {
    it(`charges the other 19 in the same run and reports the one that fails${retried === "1" ? " (after pi-backend's own retry)" : ""}`, async () => {
      const r = await job({}, { env: { ...oneBad, FAKE_BAD_RETRIED: retried } });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /charged 19, failed 0, skipped 0 of 20 subscription\(s\); 1 batch\(es\) failed, including 1 subscription\(s\) that failed on chain on their own \(offset 7\)/);
      assert.match(r.out, /Subscription at offset 7 failed on chain on its own \(txid tx7-\d+, txFailed: invokeHostFunctionTrapped\)/);
      assert.match(r.out, /\[0, 20\) failed on chain: .*running \[0, 10\) and \[10, 20\) separately/);
      assert.equal(r.count("retrying in"), 0);
      // [0,20) -> [0,10) [10,20) -> [0,5) [5,10) -> [5,8) [8,10) -> [5,7) [7,8): 9 transactions, within the bound
      // of 1 + 2 * ceil(log2(20)) = 11.
      assert.equal(r.count("FAKE submit"), 9);
      assert.ok(r.count("FAKE submit") <= 1 + 2 * Math.ceil(Math.log2(20)));
      assert.equal(r.count("invokeHostFunctionTrapped (limit"), 5, "only the parts containing offset 7 fail");
    });
  }

  it("keeps the transaction count within 1 + 2 * ceil(log2(n)) wherever the bad subscription is", async () => {
    for (const at of [0, 1, 10, 13, 19]) {
      const r = await job({}, { env: { ...oneBad, FAKE_BAD: `[${at}]` } });
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, new RegExp(`charged 19, .*\\(offset ${at}\\)`));
      assert.ok(r.count("FAKE submit") <= 11, `bad at ${at}: ${r.count("FAKE submit")} transactions`);
    }
  });

  it("splits only the subscriptions that exist in a short last batch", async () => {
    const r = await job({}, { env: { FAKE_TOTAL: "3", FAKE_EVERY_DUE: "1", FAKE_BAD: "[2]" } });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /\[0, 20\) failed on chain: .*running \[0, 2\) and \[2, 3\) separately/);
    assert.equal(r.count("FAKE submit"), 3);
    assert.match(r.out, /charged 2, failed 0, skipped 0 of 3/);
  });

  it("splits a batch that grew from one subscription before its preview", async () => {
    const r = await job({}, { env: { FAKE_TOTAL: "1", FAKE_TOTAL_LATER: "3", FAKE_EVERY_DUE: "1", FAKE_BAD: "[2]" } });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /running \[0, 2\) and \[2, 3\) separately/);
    assert.equal(r.count("FAKE submit 0 ok (limit 2)"), 1);
    assert.match(r.out, /charged 2, failed 0, skipped 0 of 3 .*\(offset 2\)/);
  });

  it("refreshes the count when a wider failed transaction previewed just one subscription", async () => {
    const r = await job({}, {
      env: {
        FAKE_TOTAL: "1",
        FAKE_TOTAL_LATER: "3",
        FAKE_TOTAL_LATER_AFTER_CALLS: "2",
        FAKE_EVERY_DUE: "1",
        FAKE_BAD: "[2]",
      },
    });
    assert.equal(r.code, 1, r.out);
    assert.equal(r.count("FAKE count"), 2);
    assert.equal(r.count("FAKE submit 0 ok (limit 2)"), 1);
    assert.match(r.out, /charged 2, failed 0, skipped 0 of 3 .*\(offset 2\)/);
    assert.doesNotMatch(r.out, /Subscription at offset 0 failed on chain on its own/);
  });

  it("names a lone subscription in a wider failed transaction when the refreshed count is unchanged", async () => {
    // For example the last, partial batch of a service: 21 subscriptions with a batch size of 20.
    const r = await job({}, {
      env: { FAKE_TOTAL: "1", FAKE_BAD: "[0]", FAKE_COUNT_STEPS: JSON.stringify(["ok", "ok"]) },
    });
    assert.equal(r.code, 1, r.out);
    assert.equal(r.count("FAKE count"), 2);
    assert.equal(r.count("FAKE submit"), 1);
    assert.match(r.out, /Subscription at offset 0 failed on chain on its own/);
    assert.match(r.out, /\(offset 0\)/);
  });

  it("doesn't call a wider failed transaction isolated or resend it when the count refresh fails", async () => {
    const r = await job({}, {
      env: { FAKE_TOTAL: "1", FAKE_BAD: "[0]", FAKE_COUNT_STEPS: JSON.stringify(["ok", "rpc_error"]) },
    });
    assert.equal(r.code, 1, r.out);
    assert.equal(r.count("FAKE count"), 2);
    assert.equal(r.count("FAKE submit"), 1);
    assert.doesNotMatch(r.out, /failed on chain on (its|their) own/);
  });

  it("also runs subscriptions added to the range during a split, which the outer loop moves past", async () => {
    // The count, preview and failed submit see 17. The split sees three more in the original range.
    const r = await job({}, {
      env: {
        FAKE_TOTAL: "17",
        FAKE_TOTAL_LATER: "20",
        FAKE_TOTAL_LATER_AFTER_CALLS: "3",
        FAKE_EVERY_DUE: "1",
        FAKE_BAD: "[0]",
      },
    });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /running \[0, 9\) and \[9, 17\) separately/);
    assert.match(r.out, /The service now has 20 subscription\(s\): also running \[17, 20\)\./);
    assert.equal(r.count("FAKE submit 17 ok (limit 3)"), 1);
    // Offset 0 takes five splits to isolate. The additional range needs its own submit.
    assert.equal(r.count("FAKE submit"), 12);
    assert.match(r.out, /charged 19, failed 0, skipped 0 of 20 subscription\(s\); 1 batch\(es\) failed, including 1 subscription\(s\) that failed on chain on their own \(offset 0\)/);
  });

  it("charges every part of a batch whose first split succeeds, and still reports the batch", async () => {
    const r = await job({ 0: ["transaction_failed", "ok"] });
    assert.equal(r.count("FAKE submit 0 transaction_failed (limit 20)"), 1);
    assert.equal(r.count("FAKE submit 0 ok (limit 10)"), 1);
    assert.equal(r.count("FAKE submit 10 ok (limit 10)"), 1);
    assert.equal(r.count("FAKE submit 20 ok (limit 20)"), 1);
    assert.equal(r.count("on chain on its own"), 0);
    assert.match(r.out, /charged 3, failed 0, skipped 37 of 40 subscription\(s\); 1 batch\(es\) failed\./);
    assert.equal(r.code, 1, r.out);
  });

  it("doesn't send a half with nothing due", async () => {
    const r = await job({ 0: ["transaction_failed", "ok"] }, { env: { FAKE_NOTHING_DUE: "[10]" } });
    assert.equal(r.count("FAKE simulate 10"), 1);
    assert.equal(r.count("FAKE submit 10"), 0);
    assert.match(r.out, /\[10, 20\) nothing due/);
  });

  for (const failure of ["transaction_not_confirmed:TIMEOUT", "unexpected_response"]) {
    it(`stops the run when a part may have landed (${failure}) during a split`, async () => {
      const r = await job({ 0: ["transaction_failed", failure] });
      assert.equal(r.code, 1);
      assert.equal(r.count("FAKE submit"), 2);
      assert.match(r.out, /\[0, 10\) FAILED: .* \| txid tx0-2/);
      assert.match(r.out, /Stopping this run/);
      assert.equal(r.count("FAKE simulate 10"), 0);
    });
  }

  it("retries a part refused by the RPC server once, as for a whole batch", async () => {
    const r = await job({ 0: ["transaction_failed", "transaction_rejected", "ok"] });
    assert.equal(r.count("FAKE submit 0"), 3);
    assert.match(r.out, /\[0, 10\) retrying in 5s/);
    assert.equal(r.count("FAKE submit 10 ok"), 1);
  });

  it("when stopped during a split, waits for the part in flight, logs its txid, then stops", async () => {
    const r = await job({ 0: ["transaction_failed", "ok"] }, {
      env: { FAKE_DELAY_MS: "1000" },
      stopWhen: "FAKE submit 0 ok (limit 10)",
    });
    assert.equal(r.code, 143, r.out);
    assert.match(r.out, /SIGTERM: waiting for batch \[0, 10\) to finish/);
    assert.match(r.out, /\[0, 10\) charged 1, .*txid tx0-2/);
    assert.match(r.out, /Stopped by SIGTERM after that batch\./);
    assert.equal(r.count("FAKE simulate 10"), 0);
    assert.equal(r.count("FAKE submit 10"), 0);
  });

  it("when stopped while the failing batch is in flight, stops before splitting", async () => {
    const r = await job({ 0: ["transaction_failed"] }, { env: { FAKE_DELAY_MS: "1000" }, stopWhen: "FAKE submit 0" });
    assert.equal(r.code, 143, r.out);
    assert.match(r.out, /\[0, 20\) FAILED: transaction_failed/);
    assert.doesNotMatch(r.out, /separately/);
    assert.equal(r.count("FAKE submit"), 1);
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
  const setupDirectory = (dir) => path.join(dir, "backend/.subscriptions");
  const setupFile = (dir) => path.join(setupDirectory(dir), "settings.env");
  const mode = (file) => fs.statSync(file).mode & 0o777;
  const expectedFile = (seed, id) =>
    "# Written by `yarn subscriptions:setup`, which replaces this whole file each time it runs.\n" +
    "# Never commit or share it. Put other settings in backend/.env (local runs) or the root .env (Docker).\n" +
    `PI_MERCHANT_SECRET=${seed}\nPI_SUBSCRIPTION_SERVICE_ID=${id}\n`;

  it("checks the values, then writes only backend/.subscriptions/settings.env, mode 600 in a 700 folder", async () => {
    // Files setup used to edit in place, including a bare CR that once moved the seed into MONGODB_PASSWORD.
    const rootEnv = "# Settings\nMONGODB_PASSWORD=ordinary\r";
    const backendEnv = "PORT=8000\r\nMESSAGE='a\rb'\n";
    const r = await setup([SECRET, "42"], { PI_MERCHANT_SECRET: "", PI_SUBSCRIPTION_SERVICE_ID: "" }, (dir) => {
      fs.writeFileSync(path.join(dir, ".env"), rootEnv);
      fs.writeFileSync(path.join(dir, "backend/.env"), backendEnv);
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE count ok"), 1);
    assert.equal(r.count("FAKE simulate"), 0);
    assert.equal(r.count("FAKE submit"), 0);
    assert.equal(read(setupFile(r.dir)), expectedFile(SECRET, "42"));
    assert.equal(mode(setupFile(r.dir)), 0o600);
    assert.equal(mode(setupDirectory(r.dir)), 0o700);
    assert.deepEqual(fs.readdirSync(setupDirectory(r.dir)), ["settings.env"]);
    assert.equal(read(path.join(r.dir, ".env")), rootEnv);
    assert.equal(read(path.join(r.dir, "backend/.env")), backendEnv);
    assert.match(r.out, /Saved to backend[/\\]\.subscriptions[/\\]settings\.env/);
    assert.match(r.out, /`docker-compose up -d --build --force-recreate backend` from the repository root/);
    assert.match(r.out, /project network needs to be recreated, see doc\/subscription-processing\.md/);
    assert.doesNotMatch(r.out, /Note:/);
    assert.ok(!r.out.includes(SECRET), "the secret is never printed");
  });

  it("replaces an existing file whole, atomically, and tightens the file to 600 and the folder to 700", async () => {
    const old = `PI_MERCHANT_SECRET=S${"B".repeat(55)}\nPI_SUBSCRIPTION_SERVICE_ID=1\nSUBSCRIPTION_PROCESS_MODE=submit\n`;
    const r = await setup([SECRET, "42"], {}, (dir) => {
      // As Docker leaves a folder it created for the mount.
      fs.mkdirSync(setupDirectory(dir), { mode: 0o755 });
      fs.chmodSync(setupDirectory(dir), 0o755);
      fs.writeFileSync(setupFile(dir), old, { mode: 0o644 });
      // A hard link to the old file keeps the old contents: the new file is renamed into place, not written into it.
      fs.linkSync(setupFile(dir), path.join(dir, "original"));
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(read(setupFile(r.dir)), expectedFile(SECRET, "42"));
    assert.equal(mode(setupFile(r.dir)), 0o600);
    assert.equal(mode(setupDirectory(r.dir)), 0o700);
    assert.equal(read(path.join(r.dir, "original")), old);
    // No temporary files are left behind.
    assert.deepEqual(fs.readdirSync(setupDirectory(r.dir)), ["settings.env"]);
  });

  it("saves readable settings even when the umask removes owner permissions", async () => {
    const r = await setup([SECRET, "42"], { NODE_OPTIONS: "--require ./restrictive-umask.js" }, (dir) => {
      fs.writeFileSync(path.join(dir, "restrictive-umask.js"), "process.umask(0o777);\n");
    });
    assert.equal(r.code, 0, r.out);
    assert.equal(mode(setupDirectory(r.dir)), 0o700);
    assert.equal(mode(setupFile(r.dir)), 0o600);
    assert.equal(read(setupFile(r.dir)), expectedFile(SECRET, "42"));
  });

  it("keeps the existing settings when a short write is followed by a write error", async () => {
    const old = `PI_MERCHANT_SECRET=S${"B".repeat(55)}\nPI_SUBSCRIPTION_SERVICE_ID=7\n`;
    const r = await setup([SECRET, "42"], { NODE_OPTIONS: "--require ./limit-settings-write.js" }, (dir) => {
      fs.mkdirSync(setupDirectory(dir), { mode: 0o700 });
      fs.writeFileSync(setupFile(dir), old, { mode: 0o600 });
      fs.writeFileSync(path.join(dir, "limit-settings-write.js"), `
        const fs = require("node:fs");
        const open = fs.openSync;
        const write = fs.writeSync;
        let settingsFd;
        let partialWrite = false;
        fs.openSync = (file, flags, ...args) => {
          const fd = open(file, flags, ...args);
          if (flags === "wx" && typeof file === "string" && file.includes("/.settings.env.")) settingsFd = fd;
          return fd;
        };
        fs.writeSync = (fd, data, ...args) => {
          if (fd !== settingsFd) return write(fd, data, ...args);
          if (partialWrite) throw new Error("Simulated settings write failure");
          partialWrite = true;
          return write(fd, Buffer.from(data).subarray(0, 64));
        };
      `);
    });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /Simulated settings write failure/);
    assert.doesNotMatch(r.out, /Saved to/);
    assert.equal(read(setupFile(r.dir)), old);
    assert.deepEqual(fs.readdirSync(setupDirectory(r.dir)), ["settings.env"]);
  });

  it("refuses to replace a symlinked file and leaves it and its target alone", async () => {
    const r = await setup([SECRET, "42"], {}, (dir) => {
      fs.mkdirSync(setupDirectory(dir), { mode: 0o700 });
      fs.writeFileSync(path.join(dir, "backend/settings"), "PORT=8000\n");
      fs.symlinkSync("../settings", setupFile(dir));
    });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /isn't a regular file/);
    assert.equal(fs.readlinkSync(setupFile(r.dir)), "../settings");
    assert.equal(read(path.join(r.dir, "backend/settings")), "PORT=8000\n");
    assert.deepEqual(fs.readdirSync(setupDirectory(r.dir)), ["settings.env"]);
    assert.ok(!r.out.includes(SECRET), "the secret is never printed");
  });

  it("refuses a symlinked folder and writes nothing through it", async () => {
    const r = await setup([SECRET, "42"], {}, (dir) => {
      fs.mkdirSync(path.join(dir, "elsewhere"), { mode: 0o755 });
      fs.symlinkSync("../elsewhere", setupDirectory(dir));
    });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /backend[/\\]\.subscriptions isn't a folder, so nothing was saved/);
    assert.equal(fs.readlinkSync(setupDirectory(r.dir)), "../elsewhere");
    assert.deepEqual(fs.readdirSync(path.join(r.dir, "elsewhere")), []);
    assert.equal(mode(path.join(r.dir, "elsewhere")), 0o755);
    assert.ok(!r.out.includes(SECRET), "the secret is never printed");
  });

  it("refuses a plain file where the folder should be", async () => {
    const r = await setup([SECRET, "42"], {}, (dir) => fs.writeFileSync(setupDirectory(dir), "x\n"));
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /isn't a folder/);
    assert.equal(read(setupDirectory(r.dir)), "x\n");
  });

  it("refuses a named pipe where the settings file should be", { skip: process.platform === "win32" }, async () => {
    const r = await run("setupSubscriptionProcessing.js", {
      input: `${SECRET}\n42\n`,
      prepare: createSettingsPipe,
      stopAfterMs: 3000,
    });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /isn't a regular file/);
    assert.ok(fs.lstatSync(setupFile(r.dir)).isFIFO());
  });

  it("disables terminal echo for the seed even when stdout is piped", async () => {
    const r = await setup([SECRET, "42"], { NODE_OPTIONS: "--require ./terminal-stdin.js" }, (dir) => {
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

  it("cancels without writing settings when Ctrl-C is pressed during the ownership check", async () => {
    const r = await setup([SECRET, "42"], { NODE_OPTIONS: "--require ./interrupt-check.js" }, (dir) => {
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
    assert.equal(read(setupFile(r.dir)), null);
    assert.equal(fs.existsSync(setupDirectory(r.dir)), false);
  });

  for (const [answers, message] of [
    [["S" + "a".repeat(55), "42"], /secret seed must be 56 characters/],
    [[SECRET, "4 2"], /service id must be a whole number/],
  ]) {
    it(`saves nothing and checks nothing when a value is malformed: ${message.source}`, async () => {
      const r = await setup(answers);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, message);
      assert.equal(r.count("FAKE count"), 0);
      assert.equal(read(setupFile(r.dir)), null);
      assert.ok(!r.out.includes(answers[0]), "the seed is never printed");
    });
  }

  it("saves nothing when the check fails", async () => {
    const r = await setup([SECRET, "42"], { FAKE_COUNT_STEPS: JSON.stringify(["simulation_failed"]) });
    assert.equal(r.code, 1);
    assert.match(r.out, /Not saved/);
    assert.equal(read(setupFile(r.dir)), null);
  });

  it("saves nothing when the input ends early", async () => {
    const r = await setup([SECRET]);
    assert.equal(r.code, 1);
    assert.match(r.out, /Setup cancelled/);
    assert.equal(read(setupFile(r.dir)), null);
  });
});

describe("settings files", { concurrency: true }, () => {
  const unset = { PI_MERCHANT_SECRET: undefined, PI_SUBSCRIPTION_SERVICE_ID: undefined };
  const files = (subscriptions, env) => (dir) => {
    if (subscriptions) {
      fs.mkdirSync(path.join(dir, "backend/.subscriptions"));
      fs.writeFileSync(path.join(dir, "backend/.subscriptions/settings.env"), subscriptions);
    }
    if (env) fs.writeFileSync(path.join(dir, "backend/.env"), env);
  };

  it("reads backend/.subscriptions/settings.env (where setup saves) even when started from another folder", async () => {
    const r = await job({}, {
      args: ["--simulate"],
      env: unset,
      prepare: files(`PI_MERCHANT_SECRET=${SECRET}\nPI_SUBSCRIPTION_SERVICE_ID=99\n`),
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Processing service 99/);
  });

  it("still reads settings set by hand in backend/.env", async () => {
    const r = await job({}, {
      args: ["--simulate"],
      env: unset,
      prepare: files(undefined, `PI_MERCHANT_SECRET=${SECRET}\nPI_SUBSCRIPTION_SERVICE_ID=98\n`),
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Processing service 98/);
  });

  it("falls back to backend/.env if the setup file is a named pipe", { skip: process.platform === "win32" }, async () => {
    const r = await job({}, {
      args: ["--simulate"],
      env: unset,
      prepare: (dir) => {
        createSettingsPipe(dir);
        fs.writeFileSync(path.join(dir, "backend/.env"), `PI_MERCHANT_SECRET=${SECRET}\nPI_SUBSCRIPTION_SERVICE_ID=98\n`);
      },
      stopAfterMs: 3000,
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Processing service 98/);
    assert.equal(r.count("FAKE submit"), 0);
  });

  it("uses the saved settings when backend/.env is a named pipe", { skip: process.platform === "win32" }, async () => {
    const save = files(`PI_MERCHANT_SECRET=${SECRET}\nPI_SUBSCRIPTION_SERVICE_ID=99\n`);
    const r = await job({}, {
      args: ["--simulate"],
      env: unset,
      prepare: (dir) => {
        save(dir);
        execFileSync("mkfifo", [path.join(dir, "backend/.env")]);
      },
      stopAfterMs: 3000,
    });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Processing service 99/);
    assert.equal(r.count("FAKE submit"), 0);
  });

  it("prefers the environment, then backend/.subscriptions/settings.env, then backend/.env", async () => {
    const both = files(
      "PI_SUBSCRIPTION_SERVICE_ID=2\n",
      `PI_MERCHANT_SECRET=${SECRET}\nPI_SUBSCRIPTION_SERVICE_ID=3\n`,
    );
    const fromFile = await job({}, { args: ["--simulate"], env: unset, prepare: both });
    assert.equal(fromFile.code, 0, fromFile.out);
    assert.match(fromFile.out, /Processing service 2 /);
    const env = { ...unset, PI_SUBSCRIPTION_SERVICE_ID: "1" };
    const fromEnv = await job({}, { args: ["--simulate"], env, prepare: both });
    assert.equal(fromEnv.code, 0, fromEnv.out);
    assert.match(fromEnv.out, /Processing service 1 /);
  });
});

describe("Docker Compose: docker-compose.yml", () => {
  const compose = require("node:child_process").spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  const skip = compose.status === 0 ? false : "docker compose isn't installed";

  // Renders the real docker-compose.yml in a temporary copy of the repository layout with a synthetic root .env.
  const render = (subscriptions) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subscription-compose-"));
    sandboxes.push(dir);
    fs.copyFileSync(path.join(BACKEND, "../docker-compose.yml"), path.join(dir, "docker-compose.yml"));
    fs.mkdirSync(path.join(dir, "backend"));
    fs.writeFileSync(path.join(dir, ".env"), "MONGODB_PASSWORD=ordinary\nDATA_DIRECTORY=./data\n");
    if (subscriptions) {
      fs.mkdirSync(path.join(dir, "backend/.subscriptions"), { mode: 0o700 });
      fs.writeFileSync(path.join(dir, "backend/.subscriptions/settings.env"), subscriptions, { mode: 0o600 });
    }
    const result = require("node:child_process").spawnSync(
      "docker",
      ["compose", "--project-directory", dir, "config", "--format", "json"],
      { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(SECRET), "the secret isn't in the rendered configuration");
    return { dir, services: JSON.parse(result.stdout).services };
  };

  const settingsMount = (dir, services) => {
    const mounts = services.backend.volumes.filter((volume) => volume.target === "/usr/src/app/.subscriptions");
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0].type, "bind");
    assert.equal(mounts[0].source, path.join(dir, "backend/.subscriptions"));
    assert.equal(mounts[0].read_only, true);
  };

  it("mounts backend/.subscriptions read-only into the backend only, and keeps simulate as the default", { skip }, () => {
    const { dir, services } = render(`# comment\nPI_MERCHANT_SECRET=${SECRET}\nPI_SUBSCRIPTION_SERVICE_ID=42\n`);
    settingsMount(dir, services);
    const env = services.backend.environment;
    assert.equal(env.PI_MERCHANT_SECRET, undefined);
    assert.equal(env.PI_SUBSCRIPTION_SERVICE_ID, undefined);
    assert.equal(env.SUBSCRIPTION_PROCESS_MODE, "simulate");
    assert.equal(env.MONGODB_PASSWORD, "ordinary");
    assert.equal(services.backend.env_file, undefined);
    for (const name of ["frontend", "mongo", "reverse-proxy"]) {
      assert.ok(!JSON.stringify(services[name]).includes(".subscriptions"), name);
    }
  });

  it("renders the same without backend/.subscriptions", { skip }, () => {
    const { dir, services } = render();
    settingsMount(dir, services);
    assert.equal(services.backend.environment.MONGODB_PASSWORD, "ordinary");
  });
});

describe("Docker: docker/processes.config.js", () => {
  // Loads the config the way the container does: from a folder that has node_modules and, when settings is given,
  // .subscriptions/settings.env next to it (docker-compose.yml mounts backend/.subscriptions there).
  const load = (env, settings) => {
    const dir = sandbox();
    const backend = path.join(dir, "backend");
    fs.copyFileSync(path.join(BACKEND, "docker/processes.config.js"), path.join(backend, "processes.config.js"));
    if (typeof settings === "function") {
      settings(dir);
    } else if (settings !== undefined) {
      fs.mkdirSync(path.join(backend, ".subscriptions"));
      fs.writeFileSync(path.join(backend, ".subscriptions/settings.env"), settings);
    }
    const script = `console.log(JSON.stringify(require("./processes.config.js").apps))`;
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: backend,
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
      timeout: 3000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return { apps: JSON.parse(result.stdout), stderr: result.stderr };
  };
  const apps = (env, settings) => load(env, settings).apps;
  const jobOf = (list) => list.find((app) => app.name === "process-subscriptions");
  const fileWith = (seed, id) => `# Written by setup\nPI_MERCHANT_SECRET=${seed}\nPI_SUBSCRIPTION_SERVICE_ID=${id}\n`;

  it("runs the job's own loop (--start) when both settings are set, so runs never overlap", () => {
    const job = jobOf(apps({ PI_SUBSCRIPTION_SERVICE_ID: "7", PI_MERCHANT_SECRET: SECRET }));
    assert.equal(job.args, "--start");
    assert.equal(job.cron_restart, undefined);
    // Long enough for a batch being sent to finish when the container stops (about 221 s at most, see the config),
    // and docker-compose.yml waits longer still, so Docker doesn't kill PM2 before PM2 gives up on the job.
    assert.ok(job.kill_timeout >= 240_000, `kill_timeout ${job.kill_timeout}`);
    const compose = fs.readFileSync(path.join(BACKEND, "../docker-compose.yml"), "utf8");
    const grace = Number(compose.match(/^\s*stop_grace_period: (\d+)s$/m)?.[1]);
    assert.ok(grace * 1000 > job.kill_timeout, `stop_grace_period ${grace}s`);
  });

  it("schedules the job from the mounted settings file and passes them to the job only", () => {
    const list = apps({}, fileWith(SECRET, "42"));
    const job = jobOf(list);
    assert.equal(job.env.PI_MERCHANT_SECRET, SECRET);
    assert.equal(job.env.PI_SUBSCRIPTION_SERVICE_ID, "42");
    assert.equal(job.env.SUBSCRIPTION_PROCESS_MODE, "simulate");
    const api = list.find((app) => app.name === "demoapp-backend");
    assert.ok(!JSON.stringify(api).includes(SECRET), "the API workers' app gets no secret");
  });

  it("prefers the environment over the mounted file, even a blank value, as the job does", () => {
    const fromEnv = jobOf(apps({ PI_SUBSCRIPTION_SERVICE_ID: "7" }, fileWith(SECRET, "42")));
    assert.equal(fromEnv.env.PI_SUBSCRIPTION_SERVICE_ID, "7");
    assert.equal(fromEnv.env.PI_MERCHANT_SECRET, SECRET);
    assert.equal(jobOf(apps({ PI_MERCHANT_SECRET: "" }, fileWith(SECRET, "42"))), undefined);
  });

  it("requires an explicit submit mode to enable Docker submissions", () => {
    for (const [configured, expected] of [[undefined, "simulate"], [" ", "simulate"], [" submit ", "submit"]]) {
      const job = jobOf(
        apps({ PI_SUBSCRIPTION_SERVICE_ID: "7", PI_MERCHANT_SECRET: SECRET, SUBSCRIPTION_PROCESS_MODE: configured }),
      );
      assert.equal(job.env.SUBSCRIPTION_PROCESS_MODE, expected);
    }
  });

  for (const [env, settings, what] of [
    [{}, undefined, "no environment and no file"],
    [{}, "", "an empty file"],
    [{ PI_SUBSCRIPTION_SERVICE_ID: "7" }, undefined, "only the service id in the environment"],
    [{ PI_SUBSCRIPTION_SERVICE_ID: " ", PI_MERCHANT_SECRET: SECRET }, undefined, "a blank service id"],
    [{}, fileWith(SECRET, " "), "a blank service id in the file"],
    [{}, fileWith("", "42"), "a blank secret in the file"],
  ]) {
    it(`leaves the job out without both settings: ${what}`, () => {
      assert.deepEqual(
        apps(env, settings).map((app) => app.name),
        ["demoapp-backend"],
      );
    });
  }

  it("starts the app without the job when the file can't be read, and prints no value", () => {
    // A folder where the file should be stands in for any read error (permissions are ignored when run as root).
    const { apps: list, stderr } = load({}, (dir) => {
      fs.mkdirSync(path.join(dir, "backend/.subscriptions/settings.env"), { recursive: true });
    });
    assert.deepEqual(list.map((app) => app.name), ["demoapp-backend"]);
    assert.match(stderr, /Couldn't read subscription settings .* \(not a regular file\)/);
  });

  it("starts the API without blocking when the settings path is a named pipe", { skip: process.platform === "win32" }, () => {
    const { apps: list, stderr } = load({}, createSettingsPipe);
    assert.deepEqual(list.map((app) => app.name), ["demoapp-backend"]);
    assert.match(stderr, /Couldn't read subscription settings .* \(not a regular file\)/);
  });
});
