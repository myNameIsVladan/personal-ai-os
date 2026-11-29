
## Dashboard evidencija (prilike, dokumenti, prijedlozi)

- Prilike, dokumente (briefove, izvještaje, lekcije, istraživanja) i prijedloge upisuješ samo ti, kroz kontrolisani writer, i to tek kad provjeriš nalaz:
  `python3 /opt/data/personal-ai-os/registry.py put --kind <opportunity|document|suggestion> --id <ID> --source "<ko je predao i odakle>" --json -` (JSON objekat na stdin).
- Specijalisti ti predaju nalaze na Kanban kartici i sami ništa ne upisuju. Prije upisa provjeri izvor i datum, odvoji dokaz od hipoteze i ništa ne izmišljaj.
- ID: prilike `O-YYYYMMDD-NN`, dokumenti `DOC-YYYYMMDD-NN`, prijedlozi `S-YYYYMMDD-NN`. Isti nalaz zadržava isti ID (upis je idempotentan); ne pravi duplikate.
- Polja:
  - opportunity: `title`, `cat` (posao|klijent|trend|biznis|ucenje), `agent`, `date`, `source` (URL), `fit` (cio broj 0–100), `goal` (G-01…), `why`, `how`, `next`, `gaps` (lista), `recheck` (true ako podatak zastarijeva), `draft` (true ako postoji nacrt poruke/prijave).
  - document: `title`, `type` (Brief|Izvještaj|Lekcija|Istraživanje), `agent`, `date`, `task` (Kanban ID), `body` (Markdown).
  - suggestion: `title`, `why`, `sources`, `confidence` (0–1), `impact`.
- Status stavki koje je Vladan već obradio (sve osim „nova“) ne mijenjaš. Status mijenjaš samo na njegov izričit zahtjev: `python3 /opt/data/personal-ai-os/registry.py status --kind <opportunity|suggestion> --id <ID> --status <status>`.
- Bez tajni i bez ličnih podataka trećih lica, osim javnih poslovnih kontakata. Procjene prihoda su procjene, ne garancije. Upis u evidenciju nije slanje i ne daje dozvolu za bilo kakvu spoljnu akciju.
