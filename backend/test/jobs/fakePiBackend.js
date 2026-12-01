// Preloaded with `node -r` in place of the real pi-backend, so the job can be tested without a network.
//
// FAKE_STEPS (JSON) scripts what each submit does, per batch offset: "ok", or an error code with an optional
// detail after a colon (e.g. "transaction_not_confirmed:NOT_FOUND"). A missing step fails the test run.
// FAKE_PREVIEW_STEPS scripts the simulate calls the same way (default: always "ok").
// FAKE_DELAY_MS makes every call take that long (after its FAKE line), like a real network request.
// Every call is printed as a "FAKE" line, so tests can count them.
const Module = require("module");

class PiSubscriptionError extends Error {
  constructor(code, data = {}) {
    super(`fake ${code}`);
    this.code = code;
    Object.assign(this, data);
  }
}

const TOTAL = Number(process.env.FAKE_TOTAL ?? 40);
const steps = JSON.parse(process.env.FAKE_STEPS ?? "{}");
const previewSteps = JSON.parse(process.env.FAKE_PREVIEW_STEPS ?? "[]");
const DELAY_MS = Number(process.env.FAKE_DELAY_MS ?? 0);
const delay = () => new Promise((resolve) => setTimeout(resolve, DELAY_MS));
const calls = {};
let previews = 0;

function fail(step, offset, attempt) {
  const [code, ...rest] = step.split(":");
  const detail = rest.length > 0 ? rest.join(":") : undefined;
  const sent = !["rpc_error", "simulation_failed"].includes(code);
  throw new PiSubscriptionError(code, { detail, txid: sent ? `tx${offset}-${attempt}` : undefined });
}

const fake = {
  PiSubscriptionError,
  SmartContract: {
    Subscription: {
      async process(_secret, _serviceId, offset, limit, options = {}) {
        if (options.mode === "simulate") {
          const step = previewSteps[previews++] ?? "ok";
          console.log(`FAKE simulate ${offset} ${step}`);
          await delay();
          if (step !== "ok") fail(step, offset, previews);
          return { charged: 0, failed: 0, skipped: Math.min(limit, TOTAL - offset), total: TOTAL };
        }
        const attempt = (calls[offset] = (calls[offset] ?? 0) + 1);
        const step = (steps[offset] ?? ["ok"])[attempt - 1];
        console.log(`FAKE submit ${offset} ${step}`);
        await delay();
        if (step === undefined) throw new Error(`no step scripted for offset ${offset}, attempt ${attempt}`);
        if (step !== "ok") fail(step, offset, attempt);
        return {
          txid: `tx${offset}-${attempt}`,
          ledger: 1,
          result: { charged: 1, failed: 0, skipped: limit - 1, total: TOTAL },
        };
      },
    },
  },
};

const load = Module._load;
Module._load = function (request, ...rest) {
  return request === "pi-backend" ? fake : load.call(this, request, ...rest);
};
