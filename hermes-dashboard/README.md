# Personal AI OS — Hermes dashboard dodatak (`pai-os`)

Novi tab u Hermes dashboardu: pregled dana, „Čeka tebe“, zadaci (tabla/lista), stranice agenata, briefovi i
izvještaji, prilike i prijedlozi. Sve se otvara sa glavnog pregleda.

```
hermes-dashboard/
  plugin/pai-os/dashboard/     ← ovo ide na server (~/.hermes/plugins/pai-os/dashboard/)
    manifest.json              tab, ikona, ulazni fajlovi
    dist/index.js              frontend (čist JS, koristi Hermesov React, bez build koraka)
    dist/style.css             stilovi, svi pod .paios (ne diraju Hermes UI)
    plugin_api.py              FastAPI rute: /api/plugins/pai-os/...
  example-data/pai/            primjer podataka = šablon za agente (~/.hermes/pai/)
  dev/                         lokalni test bez Hermesa (lažni dashboard + testovi)
  prototype/                   raniji klikabilni prototip (samo dizajn)
```

## Odakle dolaze podaci

| Šta | Izvor |
|---|---|
| Zadaci, komentari, aktivnost | ugrađeni Kanban API: `/api/plugins/kanban/board`, `/tasks/{id}` |
| Ritam dana, glavni zadaci | `~/.hermes/pai/today.json` |
| Briefovi, izvještaji, lekcije | `~/.hermes/pai/docs/*.md` |
| Prilike (poslovi, klijenti, trendovi, biznis, učenje) | `~/.hermes/pai/opportunities.json` |
| Prijedlozi | `~/.hermes/pai/suggestions.json` |
| Imena/boje agenata, tvoj korisnički ID, ciljevi | `~/.hermes/pai/config.json` |

Folder je `$HERMES_HOME/pai` (na serveru `/opt/data/pai`); mijenja se promjenljivom `PAI_DATA_DIR`.

**Kako se mapiraju statusi Kanbana na redove table:**

| Red | Kanban statusi |
|---|---|
| Čeka tebe | `review`, ili zadatak dodijeljen tebi (`userAssignees` u config.json, na serveru `user`) |
| U toku | `running` |
| Za rad | `triage`, `todo`, `ready`, `scheduled`, `blocked` (označen kao „blokirano“) |
| Gotovo | `done` (`archived` se ne prikazuje) |

**Šta dugmad rade (sve preko zvaničnog API-ja, ništa direktno u bazu):**

| Dugme | Akcija |
|---|---|
| Odobri | komentar „ODOBRAVAM“ + status `done` |
| Odgovori | tvoj odgovor kao komentar + status `done` |
| Traži izmjene | komentar „IZMJENE: …“ + status `ready` |
| Prilika / prijedlog → Napravi zadatak | novi Kanban zadatak u trijaži, sa `idempotency_key` (dupli klik ne pravi duplikat) |
| Sačuvaj / Odbaci / Kasnije | mijenja `status` u JSON fajlu |

Ništa od ovoga ne šalje mejl, poruku ni prijavu. Nacrti ostaju nacrti (L2).

## Instalacija na serveru (Hostinger, Hermes v0.23.4 u Dockeru)

**Instalirano 2026-11-29** na `89.116.139.39`, kontejner `hermes-agent-microvm-nt4i-hermes-1`, `HERMES_HOME=/opt/data`.

| Šta | Gdje u kontejneru |
|---|---|
| Dodatak | `/opt/data/plugins/pai-os/` (`plugin.yaml`, `__init__.py`, `dashboard/`) |
| Podaci za dashboard | `/opt/data/pai/` (pravi `config.json`, prazni `opportunities.json` i `suggestions.json`, `docs/`) |
| Uključen u | `/opt/data/config.yaml` → `plugins.enabled: [pai-os]` |
| Kopija config-a prije izmjene | `/opt/data/config.yaml.before-pai-os.20261129020453` |

Kako je urađeno (za ponavljanje ili ažuriranje):
1. Kopiraj folder `plugin/pai-os` u `/opt/data/plugins/pai-os` (vlasnik `10000:10000`).
2. `hermes plugins enable pai-os` (kao korisnik `10000` u kontejneru). CLI traži `plugin.yaml`, a
   agentski učitavač traži `__init__.py`; oba su u folderu, ne registruju nikakve alate.
3. Restart **samo dashboard servisa** (gateway, Telegram i cron se ne diraju):
   ```bash
   docker exec hermes-agent-microvm-nt4i-hermes-1 /command/s6-svc -r /run/service/dashboard
   ```
   Za izmjene samo u `dist/index.js` ili `dist/style.css` restart nije potreban, dovoljno je osvježiti stranicu.

Dashboard je kod Hostingera javno dostupan (port 80 → 9119) iza prijave (basic auth). Python rute dodatka su
iza iste prijave; bez nje vraćaju 401.

**Ako tab ne radi:**
- Tab se ne pojavljuje → `hermes plugins list` mora pokazati `pai-os enabled`; restartuj dashboard servis.
- Crvena poruka „Kanban API nije dostupan“ → `hermes kanban init`.
- Crvena poruka „pai-os API nije dostupan“ → restartuj dashboard servis (Python rute se učitavaju samo pri startu).
- Dugmad javljaju grešku → pošalji mi tekst greške. Izmjene idu preko `SDK.fetchJSON(url, {method, body})`, isto
  kao u Hermesovom Kanban dodatku.

**Adresa:** https://upbeat-fern-964029.hostingersite.com/pai-os (sačuvaj kao bookmark). Uvijek `https://`;
`http://` radi, ali ne preusmjerava na HTTPS, pa bi lozinka išla nešifrovano.

**Cijeli ekran:** na `/pai-os` dodatak sakriva Hermesov meni i zaglavlje, pa izgleda kao zasebna aplikacija.
Dugme „Prikaži Hermes meni“ ga vraća (pamti se u browseru), a „Hermes ↗“ otvara Hermes dashboard. Hermes kod se ne
mijenja: sakrivanje je samo u browseru i poništava se čim napustiš stranicu.

**Tabla:** u meniju lijevo biraš Kanban tablu (pamti se u browseru). Na serveru su `default`,
`chief-research-pilot`, `pai-stage2-pilot` i `personal-ai-os`.

## Uputstvo za agente (dodaj u njihove promptove)

Dashboard prikazuje samo ono što agenti upišu. Ovaj blok dodaj u prompt odgovarajućeg agenta (ili u `SHARED_FOOTER`):

```text
DASHBOARD FILES (directory: $HERMES_HOME/pai, on this server /opt/data/pai). Write UTF-8, keep valid JSON, never delete other entries, never write secrets.
- Briefs/reports/lessons/research: one Markdown file per document in docs/<ID>.md, ID = [A-Za-z0-9_.-], starting with:
  ---
  id: <ID>
  type: Brief | Izvještaj | Lekcija | Istraživanje
  title: <title>
  agent: <your profile name>
  date: <YYYY-MM-DDTHH:MM>
  task: <kanban task id, optional>
  ---
- Opportunities (Research, Client, Career, Business, Learning agents): append to opportunities.json "items":
  {"id","cat": posao|klijent|trend|biznis|ucenje,"title","agent","date","source","fit": 0-100,"goal": G01-G04,
   "status": "nova","why","how","next","gaps": [..optional],"recheck": true if time-sensitive,"draft": true if a draft message/application exists}
  Before adding, check that the same opportunity (same title/source) is not already there.
- Suggestions (Chief only): append to suggestions.json "items": {"id","title","why","sources","confidence": 0-1,"impact","status": "nova"}.
- Today (Accountability only): overwrite today.json with {"date","note","rhythm":[{"key","label","done","target"}],"top3":[{"title","taskId","done"}]}.
- Do not change the "status" of items the user already handled (anything other than "nova").
```

Primjer svakog fajla je u `example-data/pai/`.

## Lokalni razvoj i testovi

```powershell
python -m venv hermes-dashboard\.venv
hermes-dashboard\.venv\Scripts\pip install fastapi uvicorn httpx
hermes-dashboard\.venv\Scripts\python hermes-dashboard\dev\test_plugin_api.py     # 23 testa za plugin_api.py
hermes-dashboard\.venv\Scripts\python hermes-dashboard\dev\fake_hermes.py         # http://127.0.0.1:5181
```

`fake_hermes.py` pokreće pravi `plugin_api.py` nad privremenom kopijom primjera, lažni Kanban API sa
devet zadataka i stranicu koja glumi Hermes SDK (`dev/host.html`). Dugme „Tema“ gore lijevo mijenja svijetlu i
tamnu temu.

## Šta je provjereno na serveru, a šta ne
Provjereno (2026-11-29, Hermes v0.23.4):
- `SDK.fetchJSON(url, {method, body})` je način na koji i Hermesov Kanban šalje PATCH/POST.
- Kanban rute i oblik odgovora (`/board`, `/boards`, `/tasks/{id}`) na pravim podacima, uključujući tablu `personal-ai-os`.
- Rute `pai-os` se učitavaju (`Mounted plugin API routes: /api/plugins/pai-os/`) i traže prijavu (401 bez nje).
- Prioritet je cijeli broj na skali 0–3 ili 0–100 (npr. 30/50/70/90); dodatak prepoznaje obje.

Nije provjereno (traži prijavu u dashboard, to radiš ti):
- Izgled taba u pravom Hermes dashboardu i rad dugmadi (Odobri, Odgovori, Napravi zadatak) sa pravom sesijom.
