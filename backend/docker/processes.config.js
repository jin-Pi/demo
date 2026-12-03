// PM2 config file to run the app in production mode.
// Make sure the name of this file ends with config.js

const apps = [{
  name: "demoapp-backend",
  script: "/usr/src/app/build/index.js",
  exec_mode: "cluster",
  instances: 4,
}];

// Scheduled job that collects due subscription renewals (see doc/subscription-processing.md). It runs its own
// loop (--start): once when the container starts, then SUBSCRIPTION_PROCESS_EVERY_MINUTES (default 60) after each
// run ends, so runs never overlap and a long run is never cut short. It only exits over a bad setting, which a
// restart can't fix: PM2 starts it again after a minute, and after 16 such quick exits marks it errored and stops
// trying. Fix the setting and restart the container.
// It is only scheduled once PI_SUBSCRIPTION_SERVICE_ID and PI_MERCHANT_SECRET are both set (docker-compose.yml
// passes them from backend/.env.subscriptions; blank counts as not set, as in the job itself), so the app runs as
// before without them. Default to simulate even if the container was started without Compose or the mode contains
// only whitespace.
//
// PI_MERCHANT_SECRET controls the merchant wallet's funds. Here it is in the environment of the whole backend
// container: the API workers above can read it too, and it shows in `docker inspect`. That keeps this demo simple;
// in production, run the job in a container of its own that is the only one given the secret.
//
// When the container stops in the middle of sending a batch, the job waits for that call to finish so its txid is
// logged (see processSubscriptions.ts). kill_timeout gives it the time. With pi-backend 1.0.0's timeouts, a call
// takes at most about 221 s from the moment it starts: up to 30 s to load the account before the transaction's 180 s
// validity window is set, then the window, then up to 11 s more of polling for the result (pi-backend's own retry
// shares that window). 240 s leaves some margin. docker-compose.yml's stop_grace_period must stay longer than this.
const setting = (name) => (process.env[name] || "").trim();

if (setting("PI_SUBSCRIPTION_SERVICE_ID") && setting("PI_MERCHANT_SECRET")) {
  apps.push({
    name: "process-subscriptions",
    script: "/usr/src/app/build/jobs/processSubscriptions.js",
    args: "--start",
    env: { SUBSCRIPTION_PROCESS_MODE: setting("SUBSCRIPTION_PROCESS_MODE") || "simulate" },
    exec_mode: "fork",
    instances: 1,
    restart_delay: 60_000,
    kill_timeout: 240_000,
  });
}

module.exports = {
  apps,
}
