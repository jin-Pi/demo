// Tests for the subscription processing job (src/jobs), run against the built code with a fake pi-backend.
// Run with `yarn test:jobs` (it builds first). Each case runs in its own temporary folder, so your .env files are
// never read or written.
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BACKEND = path.resolve(__dirname, "../..");
const FAKE = path.join(__dirname, "fakePiBackend.js");
const SECRET = "S" + "A".repeat(55);

// A copy of build/ in a temporary backend folder (setup writes ../../.env relative to the built file).
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "subscription-job-"));
  fs.cpSync(path.join(BACKEND, "build"), path.join(dir, "backend", "build"), { recursive: true });
  fs.symlinkSync(path.join(BACKEND, "node_modules"), path.join(dir, "backend", "node_modules"));
  return dir;
}

// Runs a built job script in a sandbox with the fake pi-backend. Resolves when it exits. It's stopped after
// stopAfterMs, or as soon as its output contains stopWhen (for a job that keeps running). prepare(dir) can set up
// files first. A run that hangs is stopped after 30 s, so it fails the test instead of blocking the suite.
function run(script, { args = [], env = {}, input, stopAfterMs = 30_000, stopWhen, prepare } = {}) {
  const dir = sandbox();
  prepare?.(dir);
  const child = spawn(process.execPath, ["-r", FAKE, path.join(dir, "backend/build/jobs", script), ...args], {
    cwd: dir,
    env: { PATH: process.env.PATH, PI_MERCHANT_SECRET: SECRET, PI_SUBSCRIPTION_SERVICE_ID: "7", ...env },
  });
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
    if (stopWhen && out.includes(stopWhen)) child.kill();
  });
  child.stderr.on("data", (chunk) => (out += chunk));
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
    "transaction_not_confirmed:NOT_FOUND",
    "rpc_error",
  ]) {
    it(`retries a batch once after ${failure}, which can't have charged anyone`, async () => {
      const r = await job({ 0: [failure, "ok"] });
      assert.equal(r.code, 0, r.out);
      assert.equal(r.count("FAKE submit 0"), 2);
      assert.equal(r.count("retrying in 5s"), 1);
    });
  }

  it("retries only once, then moves on to the next batch and exits 1", async () => {
    const r = await job({ 0: ["transaction_rejected", "transaction_rejected"] });
    assert.equal(r.code, 1);
    assert.equal(r.count("FAKE submit 0"), 2);
    assert.equal(r.count("FAKE submit 20 ok"), 1);
    assert.match(r.out, /1 batch\(es\) failed/);
  });

  for (const failure of ["transaction_not_confirmed:TIMEOUT", "unexpected_response"]) {
    it(`stops the run without sending again after ${failure}, which may have landed`, async () => {
      const r = await job({ 0: [failure] });
      assert.equal(r.code, 1);
      assert.equal(r.count("FAKE submit"), 1);
      assert.match(r.out, /Stopping this run/);
    });
  }

  it("skips a batch the contract refuses, without retrying", async () => {
    const r = await job({ 0: ["simulation_failed"] });
    assert.equal(r.code, 1);
    assert.equal(r.count("FAKE submit 0"), 1);
    assert.equal(r.count("FAKE submit 20 ok"), 1);
  });

  it("retries the first preview once after an RPC error", async () => {
    const r = await job({}, { env: { FAKE_PREVIEW_STEPS: JSON.stringify(["rpc_error", "ok"]) } });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE simulate 0"), 2);
  });
});

describe("processSubscriptions: modes and settings", { concurrency: true }, () => {
  it("--simulate previews every batch, reusing the first preview, and sends nothing", async () => {
    const r = await job({}, { args: ["--simulate"] });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.count("FAKE simulate"), 2);
    assert.equal(r.count("FAKE submit"), 0);
    assert.match(r.out, /would charge 0, failed 0, skipped 40 of 40/);
  });

  it("refuses to run without the merchant secret and service id", async () => {
    const r = await job({}, { env: { PI_MERCHANT_SECRET: "", PI_SUBSCRIPTION_SERVICE_ID: "" } });
    assert.equal(r.code, 1);
    assert.match(r.out, /Missing PI_MERCHANT_SECRET and PI_SUBSCRIPTION_SERVICE_ID/);
    assert.equal(r.count("FAKE"), 0);
  });

  for (const every of ["0", "0.5", "35792"]) {
    it(`refuses --every ${every} (a whole number of minutes from 1 to 35791)`, async () => {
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

  for (const value of ["1e1", "0x14", "4294967296"]) {
    it(`refuses SUBSCRIPTION_PROCESS_EVERY_MINUTES / BATCH_SIZE written as ${value}`, async () => {
      for (const name of ["SUBSCRIPTION_PROCESS_EVERY_MINUTES", "SUBSCRIPTION_PROCESS_BATCH_SIZE"]) {
        const r = await job({}, { args: ["--start"], env: { [name]: value } });
        assert.equal(r.code, 1, `${name}=${value}: ${r.out}`);
        assert.match(r.out, new RegExp(`${name} must be a whole number`));
      }
    });
  }

  it("says which batch was in flight when it's stopped", async () => {
    // Stopped while the first submit is waiting on the (slow) fake.
    const r = await job({}, { env: { FAKE_DELAY_MS: "1000" }, stopWhen: "FAKE submit 0" });
    assert.match(r.out, /Stopped during batch \[0, 20\)\. The next run collects whatever is still due\./);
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
        stopAfterMs: 1500,
      },
    );
    assert.match(r.out, /Running every 35791 minute\(s\)/);
    assert.equal(r.count("Done in"), 1, "one run, then waiting");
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
    const r = await setup([SECRET, "42", "y"], { FAKE_PREVIEW_STEPS: JSON.stringify(["simulation_failed"]) });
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
