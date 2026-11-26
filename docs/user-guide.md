# Korisničko uputstvo — Personal AI OS

## Kako izgleda tvoj dan

| Vrijeme | Šta se dešava | Ko |
|---|---|---|
| 07:00 | Priprema se lekcija za danas (ako imaš aktivan roadmap) | Learning agent |
| 10:30 | Jutarnji briefing na Telegramu: glavni cilj, 3 zadatka, učenje, projekat | Chief Manager |
| 11:00–14:30 | Prvi radni blok | ti |
| 14:15 | Kratak presjek: šta je završeno, šta je ostalo | Accountability |
| 16:45 | Fokus za drugi blok | Accountability |
| 17:00–21:30 | Drugi radni blok | ti |
| 21:45 | Večernji check-in, 6 pitanja (odgovaraš direktno u Telegramu) | Accountability |
| 03:00 | Održavanje: dani bez check-ina se bilježe kao „nema podataka“ | sistem |

Sve termine mijenjaš u **Settings → Raspored**. Svaki posao možeš pokrenuti i odmah dugmetom ▶.

## Telegram

| Komanda | Šta radi |
|---|---|
| `/start` | Prvi put: prikazuje tvoj chat ID (upiši ga u `.env`) |
| `/today` | Današnji plan |
| `/plan` | Generiše plan odmah |
| `/status` | Agenti, budžet, napredak u posljednjih 7 dana |
| `/checkin` | Pokreće check-in odmah |
| `/stop` / `/resume` | Emergency stop / nastavak rada |
| slobodan tekst | Razgovor sa Chief Managerom. Dok traje check-in, poruke su odgovori na pitanja (`preskoči` preskače pitanje) |

## Šta možeš da pišeš Chief Manageru
- „Šta danas treba da radim?“
- „Daj mi ideju za novi projekat.“
- „Napravi roadmap za Next.js“ (delegira se Learning agentu)
- „Dodaj zadatak: pošalji CV u dvije firme“
- „Šta trenutno rade agenti?“
- „Analiziraj moj napredak.“
- „Promijeni moj plan za ovu sedmicu.“
- „Zapamti da nedjeljom ne radim.“ (čuva se kao preferencija)

Pronalaženje klijenata, poslova i istraživanje tržišta dolaze u fazi 2. Do tada će ti Chief to i reći.

## Dashboard
- **Today Overview**: prioriteti, zadaci, šta rade agenti, šta čeka odobrenje, budžet, napredak prema ciljevima.
- **AI Manager Chat**: isti razgovor kao na Telegramu.
- **Zadaci & Kanban**: tvoji zadaci (prevuci karticu u drugu kolonu) i task queue agenata (pokušaji, greške, review).
- **Check-in**: forma ako ne želiš da odgovaraš preko Telegrama; istorija zadnje 2 sedmice.
- **Learning Center**: današnja lekcija, kviz, kartice za ponavljanje (spaced repetition), roadmap-ovi, dnevnik učenja.
- **Approval Center**: sve što ima spoljne posljedice čeka tvoje odobrenje (Level 3 traži upisanu riječ `POTVRĐUJEM`).
- **Agent Activity**: status svakog agenta, pauza/nastavak, emergency stop, zadnja izvršavanja i njihov trošak.
- **Analytics**: vrijeme rada iz check-in-a, rezultati, trošak AI-ja.
- **Settings**: raspored, budžet, ciljevi, memorija, audit log.

## Prvi koraci
1. Provjeri ciljeve u **Settings → Ciljevi** (popunjeni su iz onboardinga) i dopuni ih.
2. Napravi prvi roadmap: **Learning Center → Novi learning roadmap** (npr. vještina koja ti treba za redizajn portfolija).
3. Poveži Telegram (`docs/deployment.md`, korak 1) da ti briefing i check-in stižu na telefon.
4. Odgovaraj na check-in. Sjutrašnji plan se pravi na osnovu tvojih odgovora.

## MOCK režim
Bez `ANTHROPIC_API_KEY` sistem radi u simulaciji: svi izlazi agenata su označeni sa **[MOCK]** i ne troše novac.
Kad dodaš ključ i restartuješ, agenti počinju da rade sa pravim modelima.

## Budžet
Mjesečni limit je u Settings (podrazumijevano $12). Upozorenja stižu na 50%, 80% i 100%. Kad se dostigne 100%,
rade samo briefing i check-in (uz rezervu od 10%). Zadaci blokirani zbog budžeta se sami nastavljaju kad budžet to dozvoli.
