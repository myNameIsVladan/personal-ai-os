# Deployment Guide

Target: **Hetzner Cloud CX23** (or OVHcloud VPS-1) + **Cloudflare Registrar/DNS** + **Supabase (free)** + Docker Compose + Caddy.
Estimated cost: VPS ~€6/month + domain ~$10/year + Anthropic API (budget-limited in the app).

> Nothing here has to be bought before Phase 1 is accepted locally. Verify current prices on the provider's checkout page.

## 1. Accounts & secrets

| What | Where | Goes into `.env` |
|---|---|---|
| Anthropic API key | console.anthropic.com → API Keys (set a monthly spend limit there too) | `ANTHROPIC_API_KEY` |
| Supabase project | supabase.com → New project (region: Frankfurt) → *Connect* → **Session pooler** URI | `DATABASE_URL` |
| Telegram bot | Telegram → @BotFather → `/newbot` | `TELEGRAM_BOT_TOKEN` |
| Telegram chat id | start the app, send `/start` to your bot, it replies with your id | `TELEGRAM_ALLOWED_CHAT_ID` |
| Dashboard password | `node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))"` | `DASHBOARD_PASSWORD` |
| Session secret | `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` | `SESSION_SECRET` |

## 2. Domain & DNS (Cloudflare)
1. Buy the domain in Cloudflare Registrar.
2. DNS → add `A` records pointing to the VPS IPv4: `@`, `www`, `os`.
3. SSL/TLS → mode **Full (strict)** (Caddy obtains real certificates).

## 3. VPS (Hetzner)
1. Create a CX23 server (Ubuntu 24.04, location Falkenstein/Nuremberg/Helsinki), add your SSH key.
2. Firewall (Hetzner Cloud Firewall): allow inbound TCP 22 (your IP if possible), 80, 443. Nothing else.
3. On the server:
   ```bash
   apt update && apt -y upgrade
   curl -fsSL https://get.docker.com | sh
   adduser --disabled-password deploy && usermod -aG docker deploy
   ```
4. Copy the project (private GitHub repo → `git clone`, or `scp`) to `/opt/personal-ai-os`.
5. `cp .env.example .env` and fill it in (set `NODE_ENV=production`, `DATABASE_URL`, secrets, `DOMAIN`, `OS_DOMAIN`).
6. Start:
   ```bash
   cd /opt/personal-ai-os
   docker compose up -d --build
   docker compose logs -f app
   ```
   Migrations, agent rows and the onboarding seed run automatically on start.
7. Open `https://os.<your-domain>` → log in with `DASHBOARD_PASSWORD`.
8. Backups: `chmod +x deploy/backup.sh` and add the cron line from the script header.

### Updating
```bash
git pull && docker compose up -d --build
```

### Portfolio site
Put the built static site in `deploy/portfolio/` (e.g. `next build` with `output: "export"`), then
`docker compose restart caddy`. For a server-rendered portfolio, add another service to `docker-compose.yml` and a
`reverse_proxy` block in `deploy/Caddyfile`.

## 4. Google Calendar (read-only)
1. console.cloud.google.com → new project → *APIs & Services* → enable **Google Calendar API**.
2. *OAuth consent screen* → External → add yourself as a test user → scope `.../auth/calendar.readonly`.
   **Publish the app ("In production")** — in *Testing* mode Google expires refresh tokens after 7 days.
   As the only user you will see an "unverified app" warning once; that is expected for a personal app.
3. *Credentials* → Create OAuth client ID → **Web application**, authorised redirect URI
   `https://developers.google.com/oauthplayground`.
4. developers.google.com/oauthplayground → ⚙️ → *Use your own OAuth credentials* → paste client id/secret →
   scope `https://www.googleapis.com/auth/calendar.readonly` → *Authorize* → *Exchange authorization code for tokens*.
5. Put `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` into `.env` and restart.
   The briefing will now plan around your events. If the calendar is unavailable, planning continues without it.

Gmail (read + drafts) is part of Phase 2.

## 5. Operations

| Task | How |
|---|---|
| Stop all agents now | Dashboard → Agent Activity → **Emergency stop**, or Telegram `/stop` |
| Health | `curl https://os.<domain>/api/health` |
| Logs | `docker compose logs -f app` (JSON lines) |
| Change schedule / budget | Dashboard → Settings |
| Restore backup | `gunzip -c backups/pai-….sql.gz \| docker run -i --rm postgres:17-alpine psql "$DATABASE_URL"` |

## 6. Running without Docker (alternative)
```bash
npm ci && npm run build
NODE_ENV=production node --env-file=.env apps/server/dist/index.js
```
Use systemd (`Restart=always`) and keep `HOST=127.0.0.1` behind a reverse proxy.
