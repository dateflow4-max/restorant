# Table Rewards

QR loyalty, ordering, card payments and reviews for restaurants.

## Files

| File | What it does |
|---|---|
| `index.html` | Customer site: offer, signup, code with QR and copy, menu with chat, order, card payment, review |
| `staff.html` | Staff site: PIN login, camera scanner for customer codes, today's orders, mark cash paid |
| `netlify/functions/` | Server code. Every database write goes through here, using the service role key |
| `supabase/schema.sql` | Database tables, Row Level Security, menu seed |
| `netlify.toml` | Publishes the site and routes `/api/*` to the functions |

## API routes

| Route | Method | Purpose |
|---|---|---|
| `/api/menu` | GET | Active dishes |
| `/api/signup` | POST | Create customer and 14-day code, or return the active code |
| `/api/order` | POST | Create order. Prices come from the database. Applies the appetizer reward |
| `/api/order?id=` | GET | Order status, used after payment |
| `/api/pay` | POST | Start a Flutterwave card payment |
| `/api/flw-webhook` | POST | Flutterwave confirms payment, order is marked paid, review SMS queued |
| `/api/review` | POST | Save star rating for a paid order |
| `/api/staff` | POST | Staff actions (PIN required): `check`, `orders`, `mark_paid` |
| `/api/blast` | POST | Slow-day blast (PIN required): enqueues WhatsApp promo to opted-in customers |
| `/api/openwa-webhook` | POST | Incoming WhatsApp webhook (HMAC verified, opt-out handled) |
| `/api/send-whatsapp` | scheduled */5 * * * * | Sends queued WhatsApp messages via OpenWA (spaced delays) |
| `/api/reminders` | scheduled 0 7 * * * | Day-7 visit reminder + birthday offer (7 days ahead) |

## Setup

1. **Supabase:** create a project. In SQL Editor, run `supabase/schema.sql`, then run `002_openwa.sql` to add WhatsApp opt-in, referral, idempotency, and campaigns support.
2. **OpenWA:** install and run [OpenWA](https://github.com/rmyndharis/OpenWA). Note your base URL, admin API key, session name, and pick a webhook secret. Configure the dashboard webhook:
   - URL: `https://your-site.netlify.app/api/openwa-webhook`
   - Events: `message.received`
   - Secret: same as `OPENWA_WEBHOOK_SECRET`
   - Signature header: `X-OpenWA-Signature`
3. **GitHub:** push this folder to a new repository.
4. **Netlify:** New site from Git, pick the repository. Build command: none. Publish directory: `.`
5. **Netlify environment variables:** add every variable from `.env.example` (including the OpenWA ones).
6. **Flutterwave:** in the dashboard, set the webhook URL to `https://your-site.netlify.app/api/flw-webhook` and the secret hash to the same value as `FLW_WEBHOOK_HASH`.
7. Test: open `https://your-site.netlify.app/?table=4` on a phone.

## Test checklist

- Sign up as a new customer. A code appears with a QR; a welcome WhatsApp is queued if OpenWA is configured.
- Sign up again with the same number. "Welcome back" and the same code.
- Order a dish with the code. The appetizer discount is applied.
- Pay by card using Flutterwave test cards. The status screen changes to "Payment received"; a review + referral WhatsApp is queued.
- Order with cash. Staff scan the QR, tap "Mark cash paid". The code is used, 1 point added, referral queued.
- Staff open `/staff.html` → "Slow Day Blast" to queue a promo to opted-in customers only.
- OpenWA webhook: send STOP/UNSUBSCRIBE to opt a customer out; automated messages stop immediately.
