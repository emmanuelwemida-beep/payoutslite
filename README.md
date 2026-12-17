# PayoutsLite

**Creator earnings and payouts for marketplaces, paid through Trolley.** Your platform records what each creator earns; PayoutsLite holds it through your refund window, then pays everyone above the minimum in one Trolley batch and settles each payment from Trolley's webhooks.

Built with Node.js, Express 5 and MongoDB.

## Who it's for

Course platforms, creator marketplaces, affiliate programs, gig apps: anywhere money comes in from customers and goes out to many people. Paying people internationally means bank details, tax forms and compliance; Trolley handles those in its own onboarding widget, so this service never stores a bank account number.

## How money moves

```mermaid
stateDiagram-v2
    [*] --> pending: sale recorded
    pending --> available: refund window (7 days) passes
    available --> in_payout: payout run (balance ≥ $10)
    in_payout --> paid: Trolley: processed
    in_payout --> available: Trolley: failed / returned
    paid --> [*]
```

## Features

- **Idempotent earnings:** record each sale with your own `externalId`; sending it twice is safe, and the same id with a different amount is refused
- **Refund window:** earnings stay `pending` for `HOLD_DAYS` before they can be paid out
- **Minimum payout:** creators below `MINIMUM_PAYOUT` roll over to the next run
- **One batch per run:** every eligible creator is paid in a single Trolley batch, started immediately
- **No double payouts:** each earning is claimed with a conditional update, so two runs at the same time can't pay the same earning twice
- **Safe failure:** if Trolley refuses to create the batch, every claimed earning goes straight back to `available`. If the batch exists but Trolley doesn't confirm it started (a timeout, or not enough funds), its earnings stay held and the next run checks that same batch instead of paying again
- **Webhook settlement:** Trolley's signed webhooks (HMAC-SHA256 with a 15-minute window) mark payouts paid, or return failed ones to the creator's balance with the reason
- **Creator onboarding:** one call creates the Trolley recipient and returns a signed link to Trolley's widget for payout method and tax details
- **Balances at a glance:** pending, available, in payout and paid, per creator

## Quick start

```bash
git clone https://github.com/emmanuelwemida-beep/payoutslite.git
cd payoutslite
npm install
cp .env.example .env      # set MONGODB_URI, PLATFORM_API_KEY and your Trolley sandbox keys
npm run dev
```

```bash
# Add a creator and get their Trolley onboarding link
curl -X POST localhost:4600/api/creators -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -d '{"name":"Zainab Bello","email":"zainab@example.com"}'
curl -X POST localhost:4600/api/creators/$CREATOR/connect -H "x-api-key: $KEY"

# Record a $25 course sale for them
curl -X POST localhost:4600/api/earnings -H "x-api-key: $KEY" -H "Content-Type: application/json" \
  -d '{"creatorId":"'$CREATOR'","externalId":"order-1042","amount":2500,"source":"course sale"}'

# Pay everyone who is due (run it daily from a cron job)
curl -X POST localhost:4600/api/payouts/run -H "x-api-key: $KEY"
```

In Trolley, point the webhook at `https://<your-host>/webhooks/trolley` and subscribe to payment events.

## API

All `/api` routes take `x-api-key`. Amounts are in cents.

| Method | Path | What it does |
|---|---|---|
| POST | `/api/creators` | Add a creator |
| POST | `/api/creators/:id/connect` | Create their Trolley recipient; returns the onboarding link |
| GET | `/api/creators/:id/balance` | `{ pending, available, inPayout, paid }` |
| GET | `/api/creators/:id/earnings` | Their earnings |
| POST | `/api/earnings` | Record an earning: `{ creatorId, externalId, amount, source? }` |
| POST | `/api/payouts/run` | Pay everyone due; returns payouts, who was skipped and why, and `unconfirmedBatches` that need a look in Trolley |
| GET | `/api/payouts?status=` | Payouts: processing, paid or failed |
| POST | `/webhooks/trolley` | Trolley payment updates (signature checked) |

## Tests

```bash
npm test
```

10 integration tests against a throwaway in-memory MongoDB and a fake Trolley API check request signing, onboarding links, idempotent earnings, the refund window, minimums, batching, webhook settlement (paid, returned, replayed, forged) and recovery when Trolley refuses a batch or never confirms that it started.

## Run with Docker

```bash
cp .env.example .env      # fill in your keys
docker compose up --build # the API and a MongoDB, together
```

The image installs production dependencies only, runs as a non-root user and has a health check.

## Production details

- **Request logging:** structured JSON logs (pino). Every request gets an id, returned in the `X-Request-Id` header and in 500 error bodies, so a bug report can be matched to its log line. Authorization headers and webhook signatures are never logged.
- **Fails fast:** the server refuses to start, with a clear message, if a required setting is missing from `.env`.
- **Code quality:** ESLint, run with `npm run lint`.
- **Graceful shutdown:** on SIGTERM it stops background jobs, finishes open requests and closes the database connection.

## Deploy on Render

**New → Blueprint**, pick this repo, set `MONGODB_URI` and your Trolley keys. `PLATFORM_API_KEY` is generated for you.

## Author

Built by **Wemida Emmanuel Omoniyi**, backend developer (Node.js, Express, MongoDB).

- Case study: https://wemida-emmanuel.vercel.app/projects/payoutslite
- Portfolio: https://wemida-emmanuel.vercel.app
- GitHub: https://github.com/emmanuelwemida-beep
- Email: darewemida@gmail.com

## License

MIT © Wemida Emmanuel Omoniyi
