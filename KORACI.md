# Tvoji koraci — od lokalnog testa do sistema koji radi 24/7

Sve što sam mogao da uradim sam, već je urađeno:
- ✅ Kod faze 1 (commit-ovan u git)
- ✅ Lokalni `.env` sa generisanom lozinkom za dashboard (`DASHBOARD_PASSWORD`) i `SESSION_SECRET`
- ✅ Supabase projekat **personal-ai-os** (Frankfurt, besplatan), sve tabele su kreirane i zaključane za javni pristup
- ✅ GitHub CLI instaliran (privatni repo se pravi u koraku 1)

Ostalo traži tvoj nalog ili tajne podatke, pa to radiš ti. Svaki korak traje 2–5 minuta.

---

## Korak 1 — GitHub (privatni repo)
1. Otvori **PowerShell** i ukucaj:
   ```
   gh auth login
   ```
2. Biraj redom: **GitHub.com** → **HTTPS** → **Yes** → **Login with a web browser**.
3. Kopiraj kod koji ti pokaže, pritisni Enter, u browseru ga zalijepi i odobri.
4. Javi mi „ulogovan sam“. Napraviću privatni repo i push-ovati kod.

## Korak 2 — Anthropic API ključ (da agenti rade pravi posao)
1. Idi na **console.anthropic.com** → **API Keys** → **Create Key**.
2. Tamo u **Limits** postavi mjesečni limit (npr. $15) kao dodatnu zaštitu.
3. Otvori fajl `.env` u folderu projekta (Notepad) i upiši ključ:
   ```
   ANTHROPIC_API_KEY=sk-ant-...
   ```
4. Sačuvaj. Ključ nikome ne šalji, ni meni u chat.

## Korak 3 — Telegram bot
1. U Telegramu otvori **@BotFather** → pošalji `/newbot` → izaberi ime (npr. „Vladan AI OS“) i username (mora da se završava na `bot`).
2. BotFather ti da **token**. Upiši ga u `.env`:
   ```
   TELEGRAM_BOT_TOKEN=123456:ABC...
   ```
3. Pokreni sistem (Korak 4), pa svom botu pošalji `/start`. Odgovoriće ti brojem: tvoj **chat ID**.
4. Upiši ga u `.env` i restartuj sistem:
   ```
   TELEGRAM_ALLOWED_CHAT_ID=123456789
   ```

## Korak 4 — Pokreni lokalno
U PowerShell-u, u folderu projekta:
```
npm run dev
```
Otvori **http://127.0.0.1:8787** i prijavi se lozinkom iz `.env` (`DASHBOARD_PASSWORD`).

## Korak 5 — Supabase lozinka (treba tek za server)
Projekat je napravljen automatski, pa njegovu lozinku baze niko ne zna. Postavi novu:
1. **supabase.com** → projekat **personal-ai-os** → **Project Settings → Database → Reset database password** → sačuvaj lozinku u password manager.
2. Gore klikni **Connect** → **Session pooler** → kopiraj URI i umjesto `[YOUR-PASSWORD]` stavi lozinku.
3. Taj URI ide u `.env` **na serveru** kao `DATABASE_URL=...`. Lokalno ostaje ugrađena baza (`pglite:./data/pglite`).

## Korak 6 — Server i domen (kad budeš spreman, ~7 €/mj)
1. **Cloudflare** → Registrar → kupi `.com` domen.
2. **Hetzner Cloud** → napravi server **CX23**, Ubuntu 24.04, sa svojim SSH ključem.
3. Javi mi IP adresu servera i domen. Dalje ću te voditi kroz `docs/deployment.md` (Docker, HTTPS, backup) komandu po komandu.

---

### Kad nešto ne radi
- Dashboard javlja „MOCK režim“ → `ANTHROPIC_API_KEY` nije upisan ili sistem nije restartovan.
- Bot ne odgovara → provjeri `TELEGRAM_ALLOWED_CHAT_ID` i restartuj (`Ctrl+C`, pa `npm run dev`).
- Hitno zaustavljanje svih agenata: dugme **Emergency stop** u Agent Activity ili `/stop` na Telegramu.
