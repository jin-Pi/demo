# Subscription processing job

## What it's for

Pi subscriptions run on the on-chain Subscription contract, and **renewals don't happen on their own**.
Someone has to call the contract's `process` to collect each payment that is due, at least once per billing
period. If nobody does, subscribers aren't charged. When a later processing attempt finds a renewal at least
one full billing period late, the contract turns that subscription's auto-renew off without charging it.

This job is that "someone". It runs on your server, signs with your merchant wallet (the wallet that owns
the subscription service), and collects every renewal that is due. Nothing goes through the Pi Browser.

## How to run it

From the `backend` folder:

```shell
yarn install

yarn subscriptions:setup      # 1. once: enter your merchant secret seed and service id
yarn subscriptions:preview    # 2. see what would be charged (spends nothing)
yarn subscriptions:start      # 3. run now, then wait 60 minutes after each run, until Ctrl-C
```

That's all. `setup` checks on Pi Testnet that the wallet owns the service before saving anything, and saves
the two values to `backend/.subscriptions/settings.env` (mode 600 in a mode 700 folder, never committed). Setup owns
that file and replaces it whole each time; it never edits your `.env` files. Each command builds the code first, so there's no separate
build step.

Other commands:

| Command | What it does |
| --- | --- |
| `yarn subscriptions:run` | Run once and exit (exit code 0 = every batch ran, 1 = something failed). |
| `yarn subscriptions:setup` | Run again any time to change the wallet or service. |

## What you'll see

```text
[...] [process-subscriptions] Processing service 520 (mode submit, batch size 20)
[...] [process-subscriptions] [0, 20) charged 5, failed 0, skipped 0 (txid 48f918c3..., ledger 27980714)
[...] [process-subscriptions] Done in 5.9s: charged 5, failed 0, skipped 0 of 5 subscription(s); 0 batch(es) failed.
```

The range shows the requested offsets. The final batch can contain fewer subscriptions.

- **charged:** renewals collected.
- **failed:** couldn't charge (low balance, used-up allowance, or at least one period late). The contract
  turned that subscription's auto-renew off.
- **skipped:** not due yet, or not auto-renewing.

Running it more often than needed is safe: the contract only charges what is due, so nobody is charged twice.

The job retries a confirmed transaction failure, an RPC rejection, or an RPC error before sending once after
5 seconds, unless `pi-backend` already retried it. If the outcome is unknown, including `NOT_FOUND`, the job
logs the txid and stops that run. The next run collects whatever is still due.

## Settings

You only need the two that `setup` asks for. Everything else has a default; change it in `backend/.env`
(or the root `.env` for Docker) only if you need to. All of them are in
[`subscriptionSettings.ts`](./subscriptionSettings.ts). The job takes each setting from the environment first,
then `backend/.subscriptions/settings.env`, then `backend/.env`. If an earlier version of setup saved the two
settings in `backend/.env`, the root `.env` or `backend/.env.subscriptions`, setup points them out: remove those lines,
and delete `backend/.env.subscriptions` once setup has saved the new file (nothing reads it any more).

| Setting | Default | What it does |
| --- | --- | --- |
| `PI_MERCHANT_SECRET` | required | Secret seed (starts with `S`) of the wallet that owns the service. **Keep it secret.** |
| `PI_SUBSCRIPTION_SERVICE_ID` | required | Your service's id. |
| `SUBSCRIPTION_PROCESS_EVERY_MINUTES` | `60` | Minutes to wait after a run, for `subscriptions:start` and Docker: a whole number from 1 to 35791 (about 24 days). Allow for the duration of the run when choosing an interval for your billing period. |
| `SUBSCRIPTION_PROCESS_BATCH_SIZE` | `20` | Subscriptions per transaction. |
| `SUBSCRIPTION_PROCESS_MODE` | `submit` (Docker: `simulate`) | `simulate` previews only and spends nothing. |

**Costs:** the merchant wallet pays each transaction's fee (about 0.01–0.02 Pi per batch on Pi Testnet), so
keep it funded. The job skips submission when the preview shows no renewals or auto-renew changes. If the
subscriptions change after the preview, a transaction can still land and cost a fee without processing a
renewal. A batch that fails can cost up to 3 fees in one run (`pi-backend`'s own retry plus the job's), and nobody
is charged by a failed transaction.

## On a server

- **Docker deployment:** run `setup` on the server (it needs Node.js 22.12 and `yarn install` there, or copy the
  file from a machine where you ran it), then `docker-compose up -d --build --force-recreate backend` from the
  repository root (see [deployment.md](../../../doc/deployment.md)). `docker-compose.yml` mounts
  `backend/.subscriptions` read-only into the backend container, which then runs the job by itself, every
  `SUBSCRIPTION_PROCESS_EVERY_MINUTES`, as a preview until you set `SUBSCRIPTION_PROCESS_MODE=submit` in the root
  `.env`. Logs: `docker-compose logs backend`. PM2 gives the secret only to the job, not to the API workers'
  environment, but every process in the container can read the mounted file; see the doc below for running the
  job on its own.
- **Without Docker:** keep one copy running with `--start` under a process manager (for pm2, after `yarn build`:
  `pm2 start build/jobs/processSubscriptions.js --name process-subscriptions --kill-timeout 240000 -- --start`;
  not wrapped in yarn, which lets a restart overlap a batch being sent), or add `yarn process-subscriptions` to
  your crontab behind a lock (`flock -n`), so a long run never overlaps the next.
- **Only one copy per wallet:** don't run the job on more than one server or container with the same wallet.
  Copies running at once compete for the wallet's sequence number and waste fees.

Details, including a crontab line and the warning about A2U payments from the same wallet:
[doc/subscription-processing.md](../../../doc/subscription-processing.md).

## Files

| File | What's in it |
| --- | --- |
| [`processSubscriptions.ts`](./processSubscriptions.ts) | The job: pages through the service's subscriptions and calls `process`, one batch per transaction. |
| [`subscriptionSettings.ts`](./subscriptionSettings.ts) | Every setting and its default, in one place. |
| [`setupSubscriptionProcessing.ts`](./setupSubscriptionProcessing.ts) | `yarn subscriptions:setup`: asks for the two required settings, checks them, saves them to `backend/.subscriptions/settings.env`. |
| [`../../test/jobs/`](../../test/jobs/) | Tests: `yarn test:jobs` runs the job and setup against a fake `pi-backend` (no network, nothing spent). |
