# DubMeter

**Indic dubbing for global creators, billed by the finished second, and never twice for the same line.**

Course creators, SaaS teams and channels in the US, UK and elsewhere upload an English episode. DubMeter dubs it into
Hindi, Tamil, Bengali or Telugu (Gemini transcribes, Sarvam translates and voices it). It quotes every line
before work starts, bills only human-approved audio through Stripe Billing meters, and reuses lines the client has
already paid for from a **dub memory** at a much lower rate.

## Rules the software cannot break
1. **Memory matches are deterministic.** A line is matched by the SHA-256 of its normalized text (100% = memory band) or
   by Levenshtein similarity of 85% or more (partial band). No AI decides price, and every discounted line shows what it matched.
2. **Billed ≤ quoted.** Each line is billed `min(delivered audio seconds, quoted source seconds)`, read from the WAV file itself.
3. **Rejected lines are never metered.** If a delivered line fails QC after the invoice is paid, a Stripe **credit note**
   is issued automatically and the line is removed from memory so it can't be resold.

## Stripe products used
| Step | Stripe |
|---|---|
| Onboard, save card, or buy a Season pack ($300 → $360 credit) | Checkout (setup mode / payment mode + `setup_future_usage`), Invoice for the pack receipt |
| Prepaid credit | Billing **credit grants** (paid + promotional, scoped to metered prices) and the credit balance summary |
| Usage | 13 Billing **meters** (language × band, plus rush) → metered **prices** on one **subscription** |
| Quote | Rates read live from Stripe Prices by `lookup_key` |
| Running bill | `invoices.createPreview` |
| Month close in the demo | **Test clocks** (each client gets one) |
| App reacts | Webhooks: `checkout.session.completed`, `invoice.created/finalized/paid/payment_failed`, `test_helpers.test_clock.ready` |
| Post-payment QC failure | **Credit notes** (falls back to a customer balance credit) |

## Setup
```bash
npm install
cp .env.example .env          # fill in STRIPE_SECRET_KEY (sandbox), SARVAM_API_KEY, GEMINI_API_KEY
npm run check:keys            # one tiny call per API, writes data/tts-check.wav
npm run setup:stripe          # creates meters, products and prices (safe to re-run)
npm run dev                   # http://localhost:3000
```
Local webhooks: install the Stripe CLI, then run `stripe listen --forward-to localhost:3000/api/stripe/webhook`
and put the `whsec_...` it prints into `STRIPE_WEBHOOK_SECRET`.
Even if a webhook is missed, the dashboard reconciles invoices directly, so the demo still completes.

If `check:keys` says the Gemini model isn't found, set `GEMINI_MODEL` in `.env` to a current flash model.

## Deploy (submission must be a live URL)
Any Node host that keeps a disk works. The JSON store and audio live in `DATA_DIR`.
- **Render:** Web Service, build `npm install`, start `npm start`. Add a persistent disk mounted at `/var/data` and set `DATA_DIR=/var/data`.
- **Railway:** add a volume, mount it at `/data`, set `DATA_DIR=/data`.

Set every `.env` variable on the host, with `BASE_URL=https://your-app-url`. In the Stripe Dashboard (Sandbox), go to
Developers → Webhooks and add `https://your-app-url/api/stripe/webhook` with these events: `checkout.session.completed`,
`invoice.created`, `invoice.finalized`, `invoice.paid`, `invoice.payment_failed`, `test_helpers.test_clock.ready`.
Copy its signing secret into `STRIPE_WEBHOOK_SECRET`.

## Demo script (about 3 minutes)
Prepare two short English clips (30-60 s, under 18 MB) that **start with the same spoken intro**,
e.g. "Welcome back to Northwind Academy. I'm Priya, and this is Python in Practice." Then:
1. Home → *Start as a client* → Season pack → Checkout with `4242 4242 4242 4242`. The dashboard shows $360 credit.
2. Upload **Episode 1** (Hindi + Tamil). The quote shows every line as NEW. Approve it.
3. Play the video with the Hindi track. Approve all lines with QC ≥ 4, reject one, then **Deliver and bill**. Show the meter events.
4. Upload **Episode 2**. The intro lines come back as **MEMORY** with their hash, so the quote drops. Approve, review, deliver.
5. Dashboard: the invoice preview has one line per language and band. Press **Close the month**. The test clock advances,
   the invoice finalizes, credits apply, the card is charged, and `invoice.paid` arrives as a webhook. The jobs flip to *Paid* and masters unlock.
6. In a paid job, click **Report issue** on a line. A Stripe credit note is issued and the line leaves memory.

Pitch numbers: $4.20/min new, $1.80/min partial, $0.60/min memory, +$1.80/min rush. Human Indic dubbing is typically
quoted per project at tens of dollars per finished minute.
