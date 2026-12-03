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
// run ends, so runs never overlap and a long run is never cut short. When the job exits, PM2 waits a minute
// before restarting it. If a setting causes repeated exits, fix it and recreate the container to load the new value.
//
// It is only scheduled once PI_SUBSCRIPTION_SERVICE_ID and PI_MERCHANT_SECRET are both set (blank counts as not
// set, as in the job itself), so the app runs as before without them. Each is taken from the container's
// environment if it is set there, else from .subscriptions/settings.env next to this file: docker-compose.yml
// mounts backend/.subscriptions there read-only, and `yarn subscriptions:setup` writes the file. The file is read
// with the same dotenv package as the job, once, when the container starts. Default to simulate even if the
// container was started without Compose or the mode contains only whitespace.
//
// PI_MERCHANT_SECRET controls the merchant wallet's funds. PM2 passes it only to the job (its `env` below), so it
// isn't in the API workers' environment, the container's environment or `docker inspect`. The API workers run as
// the same user in the same container, though, so they could still read the mounted file. That keeps this demo
// simple; in production, run the job in a container of its own that is the only one given the secret.
//
// When the container stops in the middle of sending a batch, the job waits for that call to finish so its txid is
// logged (see processSubscriptions.ts). kill_timeout gives it the time. With pi-backend 1.0.0's timeouts, a call
// takes at most about 221 s from the moment it starts: up to 30 s to load the account before the transaction's 180 s
// validity window is set, then the window, then up to 11 s more of polling for the result (pi-backend's own retry
// shares that window). 240 s leaves some margin. docker-compose.yml's stop_grace_period must stay longer than this.
const fs = require("fs");
const path = require("path");
const dotenv = require("dotenv");

const SETTINGS_FILE = path.join(__dirname, ".subscriptions", "settings.env");

// The mounted file's settings, or none when it's missing. Never stops the app, and never prints a value.
function readSettingsFile() {
  try {
    return dotenv.parse(fs.readFileSync(SETTINGS_FILE));
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.error(`Subscription job not scheduled: couldn't read ${SETTINGS_FILE} (${err.code || "unreadable"}).`);
    }
    return {};
  }
}

const file = readSettingsFile();
// The environment wins over the file even when it's blank, as when the job loads the file with dotenv itself.
const setting = (name) => (process.env[name] !== undefined ? process.env[name] : file[name] || "").trim();
const serviceId = setting("PI_SUBSCRIPTION_SERVICE_ID");
const merchantSecret = setting("PI_MERCHANT_SECRET");

if (serviceId && merchantSecret) {
  apps.push({
    name: "process-subscriptions",
    script: "/usr/src/app/build/jobs/processSubscriptions.js",
    args: "--start",
    env: {
      PI_SUBSCRIPTION_SERVICE_ID: serviceId,
      PI_MERCHANT_SECRET: merchantSecret,
      SUBSCRIPTION_PROCESS_MODE: setting("SUBSCRIPTION_PROCESS_MODE") || "simulate",
    },
    exec_mode: "fork",
    instances: 1,
    restart_delay: 60_000,
    kill_timeout: 240_000,
  });
}

module.exports = {
  apps,
}
