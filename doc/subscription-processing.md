# Subscription processing (scheduled job)

Subscriptions run on Pi's on-chain Subscription contract, and renewals don't happen on their own. The
merchant (the wallet that owns the subscription service) has to call the contract's `process` to collect
every payment that is due, at least once per billing period.

The backend has a job for this: [`backend/src/jobs/processSubscriptions.ts`](../backend/src/jobs/processSubscriptions.ts).
It uses `SmartContract.Subscription.process` from the [`pi-backend`](https://github.com/pi-apps/pi-nodejs)
SDK (1.x) to sign each call with the merchant's secret seed on the server, and pages through the
service's subscriptions one batch per transaction. Nothing goes through the Pi Browser, so it can run
unattended.

> Subscriptions are available on Pi Testnet only for now. The job needs Node.js 22.12 or later.

## Quick start

From the `backend` folder:

```shell
yarn install

yarn subscriptions:setup      # 1. once: enter your merchant secret seed and service id
yarn subscriptions:preview    # 2. see what would be charged (spends nothing)
yarn subscriptions:start      # 3. run now, then wait 60 minutes after each run, until Ctrl-C
```

`setup` checks on Pi Testnet that the wallet owns the service before saving anything, then saves both values to
`backend/.subscriptions/settings.env` (see [Where the settings live](#where-the-settings-live)). Run it again any
time to change the wallet or service. `yarn subscriptions:run` runs the job once and exits. Each of these commands
builds the code first, so there's no separate build step. On a server, schedule the job instead (see
[Schedule it](#schedule-it)).

## Configuration

The job reads its settings from environment variables. Nothing is hard-coded: set them to your own
service and wallet.

| Variable | Required | Description |
| --- | --- | --- |
| `PI_MERCHANT_SECRET` | yes | Secret seed (starts with `S`) of the wallet that owns the service. |
| `PI_SUBSCRIPTION_SERVICE_ID` | yes | Your service's id on the Subscription contract. |
| `SUBSCRIPTION_PROCESS_EVERY_MINUTES` | no | Minutes to wait after a run, for `yarn subscriptions:start` and the Docker deployment: a whole number from 1 to 35791 (about 24 days). Default `60`. |
| `SUBSCRIPTION_PROCESS_BATCH_SIZE` | no | Subscriptions per transaction. Default `20`. |
| `SUBSCRIPTION_PROCESS_MODE` | no | `submit` (default) sends transactions. `simulate` only previews each batch and spends nothing. `yarn subscriptions:preview` does the same for one run. The Docker deployment defaults to `simulate`: set `submit` there to start collecting. |

**Keep `PI_MERCHANT_SECRET` secret.** Anyone who has it controls the merchant wallet. Keep it in
`backend/.subscriptions/settings.env` or an environment variable on the server, never in the code, a commit or the
frontend.

### Where the settings live

`yarn subscriptions:setup` saves `PI_MERCHANT_SECRET` and `PI_SUBSCRIPTION_SERVICE_ID`, and nothing else, to
`backend/.subscriptions/settings.env`. Setup owns that folder and file: it creates the folder if needed and makes it
private (mode 700), and each run replaces the file whole (mode 600), so don't add other settings to it. It never
edits `backend/.env` or the root `.env`. Git and the Docker build ignore the folder. Setup refuses to write if the
folder or the file is a symlink.

Both ways of running the job read it:

- **Locally** (`yarn subscriptions:*`), the job takes each setting from the first of these that has it: the
  environment (your shell, PM2, Docker), then `backend/.subscriptions/settings.env`, then `backend/.env`. Put the
  optional settings in `backend/.env`.
- **With Docker**, `docker-compose.yml` mounts the folder read-only into the backend container (at
  `/usr/src/app/.subscriptions`, the same place relative to the built code), and the container's PM2 configuration
  passes the two settings to the job when the container starts. Put the optional settings in the root `.env`.

The merchant wallet pays the transaction fees, so keep it funded. The job previews each batch for free and
submits it only if the preview shows a renewal or an auto-renew change. If the subscriptions change after
the preview, a transaction can still land and cost a fee without processing a renewal. An included transaction
costs about 0.01–0.02 Pi on Pi Testnet. A batch the job retries whole (refused by the RPC server, or after an RPC
error) is sent at most 3 times in one run: `pi-backend` retries some failures once itself, and the job retries once
more only when `pi-backend` didn't (1 + 2). A batch that fails on chain is split instead (see [Run it once](#run-it-once)).
With a stable subscription count, one subscription that keeps failing in a batch of 20 costs up to 11 transactions,
and `pi-backend`'s own retry can add a fee to each one that fails (up to 6 of them).
No subscriber is charged by a failed transaction.

## Run it once

Preview first. It shows what each batch would do without sending anything:

```shell
cd backend
yarn subscriptions:preview   # preview, spends nothing
yarn subscriptions:run       # collect the renewals that are due, once
```

The output has one line per batch, then a summary:

```text
[...] [process-subscriptions] Processing service <id> (mode submit, batch size 20)
[...] [process-subscriptions] [0, 20) charged 3, failed 0, skipped 17 (txid ..., ledger ...)
[...] [process-subscriptions] Done in 9.4s: charged 3, failed 0, skipped 17 of 20 subscription(s); 0 batch(es) failed.
```

- **charged**: renewals collected.
- **failed**: charges the contract couldn't make (low balance, used-up allowance, or at least one full billing
  period late). The contract turns auto-renew off for those subscriptions without charging them.
- **skipped**: not due yet, or not auto-renewing.

**Known issue: a subscriber just above the minimum balance fails the whole transaction.** Pi's RPC currently
simulates with a higher minimum account balance (1 Pi for an account without subentries) than the network enforces
(0.98 Pi). If a subscriber's balance after the charge would fall between the two, the preview counts that charge as
failed, but the network lets it go through. The transaction wasn't prepared for that write, so the whole transaction
fails on chain (`transaction_failed`, `txFailed: invokeHostFunctionTrapped`) and nobody in it is charged. The same
happens if a subscriber tops up between the preview and the ledger. The job works around it by splitting the batch
(see below): everyone else in the batch is still charged in that run, and only the affected subscription is left
out, with its own failed transaction, until its balance changes. Subscribers who keep at least 1 Pi plus the price
aren't affected. If you call `SmartContract.Subscription.process` yourself rather than through this job, a limit of
1 isolates such a subscription the same way.

Each range shows the requested offsets; the final batch can contain fewer subscriptions. The summary uses the
latest subscription count, which can change while the job is paging through the service.

The job exits with status `0` when every batch ran and `1` otherwise, including when only some subscriptions of a
batch failed (see below).

When a batch fails, what the job does depends on whether the transaction could have landed:

- **It failed on chain** (`transaction_failed`, whether or not `pi-backend` already retried it, which it does once
  for some on-chain failures and then reports with a `firstAttempt`). One subscription can fail the whole call (see
  the known issue above), so retrying the same batch would fail again. Instead the job splits it in two and runs
  each half the usual way: preview, then send only if something is due. A half that fails on chain is split again,
  down to single subscriptions. If a wider transaction's preview saw only one subscription, the job checks the
  count again for additions before deciding whether to split (if that check fails, it doesn't split or name an
  offset). A failed transaction sent for one offset is logged
  with that offset, its txid and detail, and the job moves on. The next run tries it again. Each split is logged,
  and the summary names those subscriptions:

  ```text
  [...] [0, 20) failed on chain: one subscription can fail the whole call, so running [0, 10) and [10, 20) separately (each a new transaction).
  ...
  [...] Subscription at offset 7 failed on chain on its own (txid ..., txFailed: invokeHostFunctionTrapped): left for the next run, moving on.
  ...
  [...] Done in 41.2s: charged 19, failed 0, skipped 0 of 20 subscription(s); 1 batch(es) failed, including 1 subscription(s) that failed on chain on their own (offset 7).
  ```

  Each part that is sent is a new transaction with its own fee. With a stable count, one subscription that keeps
  failing in a batch of `n` costs at most `2 × ceil(log2 n)` transactions more than the batch itself (at most 11
  in all for the default batch size of 20). If every subscription in that batch fails, it is at most `2n − 1`.
  Subscriptions added to the range during the split are processed separately and can cost additional fees.
- **It was refused** (`transaction_rejected`: the RPC server didn't accept it, so it never ran). That doesn't depend
  on which subscriptions are in the batch, so splitting wouldn't help: the job waits 5 seconds, simulates the batch
  again, and tries it once more if there is still work to do. When `pi-backend` already retried it (`firstAttempt`),
  the job moves on, and the next run collects that batch.
- **It may have landed** (any `transaction_not_confirmed`, including `NOT_FOUND`, or `unexpected_response` with a
  `txid`). The job logs the txid and stops that run. An RPC lookup can miss a transaction when the server lags.
  The next run collects whatever is still due.
- **It was never sent.** After an RPC error (`rpc_error`, e.g. a timeout), the job retries once after 5 seconds,
  like a refused transaction. After anything else (for example the contract refusing the call in simulation), it moves on to the
  next batch.

Running the job again is otherwise safe, because the contract only charges subscriptions that are due.

If the job is stopped (Ctrl-C, or the container stopping) while a batch is being sent, it waits for that call to
finish (at most about 4 minutes) and logs its txid before it stops. The Docker deployment allows for that wait.
A second signal to the job stops it immediately. The log says which batch was in flight, and its transaction
may still land.

To use Ctrl-C for both interrupts in a terminal, run `yarn build` and then
`node build/jobs/processSubscriptions.js --start` from `backend/`. When you use `yarn subscriptions:start`,
Yarn can return control to your shell after the first Ctrl-C while the job is still finishing the batch. Wait
for the job's final log line before starting it again.

## Schedule it

### Docker deployment (built in)

With the [Docker deployment](./deployment.md), the backend container schedules the job itself (with PM2,
see [`backend/docker/processes.config.js`](../backend/docker/processes.config.js)). Run `yarn subscriptions:setup`
in `backend/` on the server; `docker-compose.yml` mounts the `backend/.subscriptions` folder it writes to into the
backend container. Setup runs outside Docker, so the server needs Node.js 22.12 or later and `yarn install` in `backend/`
(the deployment guide installs only Docker). Or run setup in a checkout on another machine and copy the file it
writes to `backend/.subscriptions/settings.env` on the server (`chmod 700` the folder, `chmod 600` the file). If the
backend container started before the folder existed, Docker created it empty, owned by root on Linux: run setup as
root, or change the folder's owner to you first (`sudo chown`). Without the file the app runs as before, without
the job. Set the optional settings in the `.env` file at the root of the repository:

```shell
# optional, minutes between runs:
SUBSCRIPTION_PROCESS_EVERY_MINUTES=60
# preview before enabling submissions (the default for Docker):
SUBSCRIPTION_PROCESS_MODE=simulate
```

Then rebuild and recreate the backend: `docker-compose up -d --build --force-recreate backend`. The job runs once when the
container starts, then `SUBSCRIPTION_PROCESS_EVERY_MINUTES` after each run ends. It isn't scheduled at all while `PI_SUBSCRIPTION_SERVICE_ID` or
`PI_MERCHANT_SECRET` is empty. Read its output with `docker-compose logs backend`; a run that fails also logs a
`RUN FAILED` line to stderr, which you can alert on.

Check the preview logs, then change `SUBSCRIPTION_PROCESS_MODE` to `submit` and run
`docker-compose up -d backend` again. A value exported in the shell takes precedence over the root `.env` for the
optional settings. After setup changes `backend/.subscriptions/settings.env`, run
`docker-compose up -d --force-recreate backend`: the file is read when the container starts, and Compose can't see
a change inside the mounted folder, so a plain `up -d` keeps the running container.

If Docker Compose 1.27.4 on Docker Engine 29 reports that the project network needs to be recreated
(`com.docker.network.enable_ipv6`), run `docker-compose down` and then `docker-compose up -d --build`
from the repository root. This stops and restarts the full stack, including the API. The database
keeps its data in the host directory mounted by Compose.

**Who can see the secret.** Only the backend container gets the folder. Inside it, PM2 passes
`PI_MERCHANT_SECRET` to the job's process only: it isn't in the container's environment, the API workers'
environment or `docker inspect`. But the API workers run as the same user in the same container, so they (or
anyone who can `docker exec` into it, or read the folder on the host) could still read the mounted file. That's
fine for this demo; in production, run the job in a separate container (or on a separate host) that is the only
one given the secret.

Pick an interval that, with the duration of a run, fits inside your service's billing period. The next run
starts after the previous one ends and the interval elapses. If the job exits, PM2 waits a minute before restarting it.
If a setting causes repeated exits, fix it and recreate the backend as described above.
Runs never overlap within one container: if you run several
backend containers (replicas, or several hosts), give the job's settings to only one of them, or their runs
will overlap (see [Your own server](#your-own-server)).

### Your own server

**Run one copy of the job per wallet.** Every copy signs with the same merchant wallet, and two copies running
at once build transactions on the same sequence number: only one of each pair can land, the other copy's batch
fails, and the retries that follow cost fees. Don't run the job in more than one deployed instance (several servers or containers with the
same `PI_MERCHANT_SECRET`), and don't start it by hand while the scheduled one is running.

The simplest way is to keep one copy running with `--start` under a process manager that restarts it. It runs
the next run only after the previous one ends, so runs never overlap. With pm2, build first and start the built
file with node directly:

```shell
yarn build
pm2 start build/jobs/processSubscriptions.js --name process-subscriptions --kill-timeout 240000 -- --start
```

Don't wrap it in yarn (`pm2 start "yarn subscriptions:start"`): yarn exits as soon as pm2 stops it, so pm2
doesn't wait for a batch that is being sent. A `pm2 restart` then starts a second copy while the first is still
sending, and the first copy's last lines (its txid) are lost. `--kill-timeout 240000` gives a batch that is being
sent time to finish; pm2's default (1.6 seconds) kills the job mid-batch. With systemd, set `TimeoutStopSec=250`
for the same reason (the default is 90 seconds).

To use cron instead (`crontab -e`), make the line exclusive, so a run that is still going when the next one is
due makes cron skip that one instead of starting a second copy. On Linux, `flock -n` does that. This line runs
the job every hour and appends the output to a log file in your home folder:

```crontab
0 * * * * cd /path/to/demo/backend && PATH=/path/to/node/bin:$PATH flock -n /tmp/process-subscriptions.lock yarn process-subscriptions >> "$HOME/process-subscriptions.log" 2>&1
```

A skipped run logs nothing; the next one collects whatever is due. macOS doesn't come with `flock`: install it
(`brew install flock`) or use `yarn subscriptions:start` as above.

Cron doesn't load your shell's `PATH`, so replace `/path/to/node/bin` with the folder that `dirname "$(which node)"`
prints (`yarn` must be in it too, or use its full path).

The settings come from `backend/.subscriptions/settings.env` and `backend/.env` as usual (see
[Where the settings live](#where-the-settings-live)). Build the backend (`yarn build`) after each update so the
job runs the current code.

## Don't run it at the same time as A2U payments from the same wallet

Every transaction uses the sending account's next sequence number. If `PI_MERCHANT_SECRET` is also the
wallet you use for App-to-User payments, a `process` call and a payment built at the same moment can get
the same sequence number, and only one of them lands. Schedule the job when your server isn't sending
payouts, or use a separate wallet. See the
[`pi-backend` README](https://github.com/pi-apps/pi-nodejs#subscription-processing-server-side) for details.
