// PM2 config file to run the app in production mode.
// Make sure the name of this file ends with config.js

const apps = [{
  name: "demoapp-backend",
  script: "/usr/src/app/build/index.js",
  exec_mode: "cluster",
  instances: 4,
}];

// Scheduled job that collects due subscription renewals (see doc/subscription-processing.md).
// It is only scheduled once PI_SUBSCRIPTION_SERVICE_ID and PI_MERCHANT_SECRET are both set (blank counts as not
// set, as in the job itself), so the app runs as before without them.
// PM2 runs it once when the container starts, then on the cron schedule. `autorestart: false` keeps PM2
// from restarting it each time it exits.
const setting = (name) => (process.env[name] || "").trim();

// PM2 refuses the whole config, so the app too, when a cron pattern is invalid. An invalid pattern falls back to the
// default instead. It's checked with the parser PM2 itself uses (croner, from PM2's own install), or, if that
// can't be found, by its number of fields.
const DEFAULT_CRON = "0 * * * *";
function checkCron(cron) {
  let croner;
  try {
    croner = require(require.resolve("croner", { paths: [require("fs").realpathSync(process.argv[1])] }));
  } catch {
    if (![5, 6].includes(cron.split(/\s+/).length)) throw new Error("it needs 5 or 6 fields");
    return;
  }
  croner(cron);
}

function subscriptionCron() {
  const cron = setting("SUBSCRIPTION_PROCESS_CRON");
  if (!cron) return DEFAULT_CRON;
  try {
    checkCron(cron);
    return cron;
  } catch (err) {
    console.error(`SUBSCRIPTION_PROCESS_CRON "${cron}" isn't a valid cron pattern (${err.message}); using "${DEFAULT_CRON}".`);
    return DEFAULT_CRON;
  }
}

if (setting("PI_SUBSCRIPTION_SERVICE_ID") && setting("PI_MERCHANT_SECRET")) {
  apps.push({
    name: "process-subscriptions",
    script: "/usr/src/app/build/jobs/processSubscriptions.js",
    exec_mode: "fork",
    instances: 1,
    cron_restart: subscriptionCron(),
    autorestart: false,
  });
}

module.exports = {
  apps,
}
