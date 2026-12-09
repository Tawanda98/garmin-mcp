# Garmin MCP

**Ask Claude or ChatGPT about your own running data.**

> "How did I sleep this week?"
> "Compare my last three 10k races."
> "Is my heart rate drifting on long runs?"

This connects your Garmin Connect account to Claude or ChatGPT so you can
just ask. It runs on your own free Cloudflare account — your data and your
Garmin key never pass through anyone else's server, including mine.

Free. No subscription. Nothing to install.

---

## Set it up

### 1. Get your Garmin key

Sign in to Garmin Connect on the web and open
**[Personal API Key](https://connect.garmin.com/app/settings/personalApiToken)**.

Click **Create Key**, accept the terms, choose **one year**, then **Create**.
Copy the key straight away — Garmin shows it once and never again.

### 2. Deploy it

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Tawanda98/garmin-mcp)

You'll need a free Cloudflare account and a free GitHub account. The button
copies this project into your GitHub, sets up storage, and puts it live at a
URL of your own. Takes about two minutes.

### 3. Finish in your browser

Open the URL Cloudflare gives you. A page asks for your Garmin key. Paste it
and press save.

It checks the key works, then shows you two things: your **server URL** and a
**token**. Copy both — the token is shown once.

### 4. Add it to your assistant

**Claude** — Settings → Connectors → Add custom connector. Paste the URL,
choose API key authentication, paste the token.

**ChatGPT** — Settings → Connectors → Add. Same two values.

Then ask it about your running.

---

## What you can ask

| | |
|---|---|
| **Activities** | every run with pace, heart rate, cadence, elevation, training effect |
| **One activity** | full detail including splits |
| **Sleep** | nightly duration and stages |
| **HRV** | daily heart rate variability, status, baseline |
| **VO2max** | how it has moved over time |
| **Stress** | daily scores |
| **Daily totals** | steps, calories, resting heart rate, body battery |
| **Heart rate zones** | your zones and whether they're based on max HR or threshold |

---

## Questions

**Can you see my data?**
No. The project is just code. Your copy runs in your Cloudflare account with
your key, and talks only to Garmin. Nothing reports back to me.

**Does it cost anything?**
No. Cloudflare's free tier allows 100,000 requests a day; you'll use a
handful. Garmin's Personal API is free.

**Why do I need a GitHub account?**
Cloudflare's one-click deploy copies the project into your GitHub so you own
your copy and can update it later. It's a free signup and you never have to
open it again.

**My Garmin key expired.**
Garmin emails you about a week before. Create a new key, then delete the
`config` entry from your Worker's KV namespace in the Cloudflare dashboard
and reload your Worker URL — the setup page comes back.

**Someone else might find my URL.**
That's why there's a token. Requests without it get rejected. Do the setup
step promptly after deploying, since an unconfigured Worker will accept setup
from whoever reaches it first.

**It says my data only goes back a few months.**
Garmin's API serves what's in your Garmin Connect account. If the watch is
new, that's your history.

---

## For developers

No dependencies. A single Worker speaking MCP's JSON-RPC directly.

```bash
npm install
npx wrangler deploy
```

You can skip the browser setup by setting secrets instead — they take
precedence over the stored config:

```bash
npx wrangler secret put GARMIN_API_KEY
npx wrangler secret put MCP_AUTH_TOKEN
```

`npx wrangler tail` streams live logs.

Built on [Garmin's Personal API](https://developer.garmin.com/gc-developer-program/personal/),
which is for individuals reading their own data. That's why everyone runs
their own copy rather than sharing a hosted service.

MIT licensed.
