# Transskriberingsapp til ØLLGAARD: projektregler

Medarbejderen indtaler en note på telefonen, giver den et navn og får et referat som Word-dokument på mail. Erstatter Notta.ai.

**Ny session: læs først `docs/overdragelse.md`.** Den beskriver, hvad der er bygget, beslutninger, konti, kendte mangler og næste skridt. Opsætning og udgivelse: `docs/vejledning.md`.

Repoet er offentligt. Disse filer ligger kun i projektmappen og må aldrig i git: `.env`, `docs/overdragelse.md`, `docs/plan-*.md` (aktuelle design og planer), `docs/planer/` (gamle planer), `arkiv/` (lokalt arkiv), `docs/it-opsaetning.md` (til IT), `docs/test-resultater.md`, `docs/udrulning.md` (tjekliste før udrulning), `docs/dataoverblik.md` (hvor data ligger, til databeskyttelse og IT). `npm run tjek:hemmeligheder` fejler, hvis de kommer med. Interne beslutninger, navne og aftaler skrives kun der.

## Krav der aldrig må brydes

- Data må ikke bruges til træning eller gives videre: kun betalt Gemini API, `store: false`, filer slettes hos Google efter brug.
- En fremmed må aldrig kunne koste penge: adgangstjekket er det første, serveren gør på `POST /transskriber`, før lyden læses. Fejler lukket.
- Alle ansatte i ØLLGAARDs tenant har adgang, gæster har ikke. Serveren kræver gyldig signatur, `iss` og `aud` (v1 eller v2), `exp`, `tid`, scope `access_as_user` og `acct = 0`. Mailadressen afgør aldrig adgang.
- En optagelse må aldrig gå tabt: Lyd slettes kun, når Microsoft har svaret 202 på mailen, eller brugeren selv har valgt Slet.
- Sendte noter (tekst, referat og PDF, uden lyd) bliver på telefonen i 7 dage efter første afsendelse og slettes derefter automatisk. Noter, der ikke er sendt eller er fejlet, slettes aldrig automatisk. "Send referat igen" bruger det, der ligger på telefonen, og koster intet AI-kald.
- Lydkvaliteten sættes ikke ned: ingen nedsampling, og ingen omkodning med én undtagelse (brugerens ja 15. dec. 2026): kan Google ikke læse en bid i den mindste størrelse (5 min.), eller kan filen ikke klippes, afkoder telefonen den og sender den som WAV (PCM) med lydens egen samplerate og antal kanaler, 16 bit (24 bit, når filen selv har 24 bit), i bidder på 5 min. (`app/js/omkodning.js`). En del over 35 min. klippes i bidder på 30 min. med 30 s overlap, kun mellem hele lydrammer, så lyden er byte for byte den samme (brugerens ja 18. nov. 2026). En optagelse eller fil må højst vare 4 timer.
- Der må aldrig mangle tekst, uden at det står der: en tom bid prøves igen, og er den stadig tom, står "[Dette afsnit (tidsrum) kunne ikke transskriberes]" i bilaget, mailen, Word og på trin-skærmen. Teksten til referatet og talkontrollen har ingen tal (`HUL_TEKST` i `server/src/samling.js`).
- Referatet må aldrig opfinde noget. Reglerne står i `server/src/referat.js`. Den fulde transskription følger altid med som bilag i Word-dokumentet. Mailen har kun Word-dokumentet; PDF'en sendes kun som reserve, hvis Word mangler (fejlet på serveren eller gamle noter). Serveren laver stadig PDF'en til det og til ældre apps.
- Design: ØLLGAARDs blå (`#2D89E5`, knapper `#0E5AA3`) og `#282828`, systemskrift, store knapper, tekst mindst 18 px (statusmærkerne Sendt, Venter og Fejlet 16 px). Mørk tilstand følger telefonen (farverne er variabler øverst i `app/styles.css`). Logoet ligger i `app/ordmaerke.svg` (`app/ordmaerke-lys.svg` i mørk tilstand) og `app/maerke.svg`. App-ikonet er hvidt Ø på `#0E5AA3`.
- Forsiden har en fast bundlinje med Tidligere, Optag og Upload lydfil, og Stop ligger præcis, hvor Optag lå. Al bevægelse har en udgave til "reducer bevægelse", og kun `transform` og `opacity` animeres.
- Lydkurven på optageskærmen må aldrig kunne stoppe en optagelse: den lytter kun med, alle dens fejl sluges, og den stopper aldrig mikrofonens spor.
- Ingen hemmeligheder i git, i `app/` eller i logs. Læs aldrig `.env*`.
- GitHub-kontoen PilotOLLGAARD må kun have denne ene GitHub Pages-side, og repoet `pilotollgaard.github.io` må aldrig oprettes. Alle Pages-sider på kontoen deler adressen `https://pilotollgaard.github.io`, så en anden side kunne læse login og optagelser. Skal der flere sider til, skal appen først have sit eget domæne.
- Kør `npm run tjek:hemmeligheder` før hvert push, også til `main`. Testen på GitHub kører først, når historikken allerede er offentlig. Push aldrig tags eller andre grene end `main`.
- Brug aldrig rigtige byggepladsnoter i udvikling eller test.

## Arkitektur

iPhone/Android-PWA (`app/`, ren HTML/JS uden build, GitHub Pages) → server (`server/`, Node 24, eneste afhængighed er `pdfkit`, Google Cloud Run, `europe-north2`) → transskription med Gemini 3.8 Flash (Gemini 3.5 Transcribe som reserve for korte optagelser, `TRANSSKRIPTION_FOERST`) → referat med Gemini 3.8 Flash (`server/src/referat.js`) → PDF i hukommelsen med Lato og logo (`server/src/pdf.js`) og Word-dokument med logo (`server/src/docx.js`, egen ZIP uden nye afhængigheder). Telefonen sender mailen med Word-dokumentet via Microsoft Graph (`app/js/mail.js`). Feedback ("Giv feedback") sendes også fra telefonen via Graph, fra brugerens egen konto til rw@ollgaard.dk (`app/js/feedback.js`); den går aldrig til serveren eller AI. Azure bruges ikke.

| Fil | Ansvar |
|---|---|
| `server/src/adgang.js` | Tjek af Entra-bevis |
| `server/src/handler.js` | `POST /transskriber`: adgang → format → transskription → referat → PDF og Word. Headere `x-titel`, `x-type` (kun gamle noter), `x-varighed` (over 9000 s afvises), `x-optaget`, `x-kun-tekst` (kun teksten), `x-afsnit` (sammen med `x-kun-tekst`: også afsnittene med tider), `x-smaabidder` (appen kan dele bidden, se gemini.js), `x-reserve` (appen beder om Transcribe til en tom bid), `x-referat-mangler` (appen forstår `{tekst, referatMangler}`, når referatet fejler efter transskriptionen), `x-job` (se `jobs.js`; også på `/referat`). `GET /job/<id>`: adgang først, svaret eller 202 efter højst 20 s, 404 for ukendt eller en anden brugers job. Googles filter giver 422 `blokeret`. `POST /referat`: ét referat af `dele` med bidder (eller gamle `tekster`), højst 200 bidder, 150 s. Hvert færdigt referat logger `{ haendelse: 'referat-faerdig', kilde }` (ét tal pr. note til brugsoverblikket, kun koder) |
| `server/src/jobs.js` | Fejlen 17. dec. 2026 (låst skærm lukkede forbindelsen, serveren stoppede, tre betalte transskriptioner tabt): med `x-job` gøres arbejdet færdigt, og svaret (aldrig lyden) holdes 15 min. i hukommelsen for samme bruger (tenant og oid). Står i dataoverblikket. Appen henter det med `hentJob` (`app/js/transskribering.js`); den hele notes job-id gemmes på noten, så Prøv igen ikke betaler igen |
| `server/src/samling.js` | Samler bidder og dele til én tidslinje: fjerner overlappet (fælles ordrække på 6 ord, ellers en omtrentlig, ellers midten; har den ene bid sprunget en sætning over, flyttes klippet, så den bevares; lange afsnit, der rækker ind i overlappet, tæller med), "Del n: filnavn", afbrudte dele og huller |
| `server/src/gemini.js` | Upload, transskription og sletning hos Google. Venter, til filen er ACTIVE, hvis Google stadig behandler den. En 400 logges også med Googles egen besked, renset (`googleBesked`: uden citeret tekst, mails, nøgler og adresser, højst 200 tegn). En 400 logges med fast `googleGrund` (fx `fil-ikke-klar`, `lyd`), aldrig beskeden. Flash først; Transcribe tager over ved 429/5xx (højst 400 s lyd) og ved Googles indholdsfilter. Sender appen `x-smaabidder: 1`, og er bidden over Transcribes grænse (400 s), gives blokeringen straks videre, så appen prøver mindre bidder med Flash før Transcribe. Højst ét kald til Transcribe ad gangen pr. server; efter en blokering ventes et 429 ud |
| `server/src/genforsoeg.js` | Genforsøg ved 429, 5xx og netfejl. Dagsgrænsen giver 503 `kvote` |
| `server/src/afsnit.js` | Flashs `[mm:ss]`-markører (også midt i linjen, når der er mindst tre): fjernes fra teksten, rettes med varigheden og deler bilaget i emner med undertitel |
| `server/src/referat.js` | Referatets prompt, skema og emner. `server/src/tal.js`: tal, der ikke blev sagt, bliver [uklart] |
| `server/src/pdf.js`, `server/src/docx.js` | PDF og Word med samme indhold |
| `server/src/konfig.js` | Miljøvariabler og standarder (500 MiB, 840 s, verbatim, modeller) |
| `app/js/optager.js` | Optagelse, afbrydelser, varighed. Højst 4 timer (59 min., hvis optagelsen ikke kan klippes). Delen afsluttes, når appen skjules (en webapp kan ikke optage med låst skærm). Skærmlåsen tages igen, når telefonen slipper den (højst 5 gange pr. del); kan den ikke tages, advares der |
| `app/js/notifikation.js` | Notifikationer fra telefonen (ingen push fra serveren): stoppet, ikke sendt endnu, sendt og fejlet, ét tag pr. slags, så der aldrig ligger to. Et tryk åbner målet (`sw.js` → `?aabn=` eller besked; skifter kun skærm fra forsiden). Fjernes, når appen kommer frem. Status og hjælp under Information |
| `app/js/lydfil.js` | Upload lydfil: kontrol af format, størrelse og varighed (4 timer, ogg/flac/aac 2½ time), flere filer (højst 10) som én note, gemning uden omkodning i stykker på 8 MB som bytes (et Blob-udsnit af filen gemte på iPhone filens første bytes, fejlen 15. dec. 2026), fil fra del-menuen (Android) |
| `app/js/opdeling/` | Klipper lyd i bidder uden at røre lydrammerne: fragmenteret og almindelig MP4 (første lydspor; spor uden lyd og andre codecs end AAC går også), WebM, MP3, WAV. `beskriv` giver filens opbygning som koder til advarslen. Kan en fil ikke læses, sendes den hel |
| `app/js/forloeb.js` | Navngiv og send. En hel optagelse, Google afviser (422: kan ikke bruge lyden, eller filteret), prøves straks i småbidder på 10 og 5 min., så én dårlig del ikke stopper referatet (fejlen 30. nov. 2026); Prøv igen sender aldrig hele filen igen. Bidder (højst 3 ad gangen, hver tekst gemmes straks; en blokeret, tom eller hullet bid (spring på over 2 min. i Flashs tider og under 60 ord/min.) prøves som 10- og 5-min.-bidder og derefter med den anden model; Flashs betalte tekst bevares, hvis reserven fejler; midlertidige fejl ventes ud 20 og 60 s), flere dele og filer, genforsøg, genstart, Send referat igen, Slet med Fortryd, oprydning efter 7 dage. Kan Google stadig ikke læse den mindste bid (eller kan filen ikke klippes), sendes den som WAV (omkodning.js; fejlen 15. dec. 2026); en afkodning, appen ikke nåede at gøre færdig, prøves ikke af sig selv igen. Afviser Google lyd, får rw@ollgaard.dk en advarsel med kun tal og koder (`vedAdvarsel`). Lyd slettes kun ved 202 eller Slet |
| `app/js/omkodning.js` | Sidste trin, når Google ikke kan læse lyden: afkoder bidden (OfflineAudioContext ved lydens egen samplerate) og laver WAV i bidder på 5 min. med samme kanaler, 16 bit (24 bit, når filen har 24 bit) |
| `app/js/feedback.js` | Feedback til rw@ollgaard.dk: ren tekst (højst 2.000 tegn), app-version og telefontype. Gemmes i en kø på telefonen og fjernes først ved 202; sendes igen, når nettet eller login er tilbage. Samme vej sender advarsler (`lavAdvarselTekst`, egen kø `advarselKoe`), når Google ikke kunne læse lyd |
| `app/js/app.js` | Kun brugerflade |
| `app/js/vaagen.js` | Holder skærmen tændt, mens et referat sendes (Wake Lock), og tager låsen igen, når appen kommer frem. Kaster aldrig |
| `app/js/ventetid.js` | Anslået ventetid på trin-skærmen ("Ca. 1 minut tilbage – lad appen være åben"), ud fra længde og størrelse og testbænken 2. dec. 2026 |
| `app/js/lydkurve.js` | Lydkurven på optageskærmen: måler lyden på optagelsens egen strøm og tegner søjler. Kaster aldrig |
| `app/js/tilbage.js` | Telefonens tilbage (Android-knappen og swipe) går ét skridt tilbage i appen. Går aldrig selv tilbage ud fra en gammel historik |
| `scripts/lokal.js` | Lokal server med falsk login, falsk Gemini og falsk referat. Rigtig handler og PDF |
| `scripts/tjek-hemmeligheder.js` | Finder nøgler og interne dokumenter i git og historikken |
| `scripts/opsaetning/` | `opsaet-google.sh` (Google Cloud, én gang) og `lav-ikoner.js` (ikoner, lyst ordmærke og iPhones startskærme i `app/start/`; kun med `--server` også logo-PNG til PDF'erne) |
| `scripts/proev/` | `proev-referat.js` (rigtig Gemini, koster penge) og `test-adgang.js` (udgivet server afviser fremmede) |
| `scripts/testbaenk/` | Testlyd og målinger mod rigtig Gemini (koster penge, spørg først). `lange.js` måler 1-3 timer og to filer i bidder (`--falsk` er gratis). `lav-klippelyd.js` laver testlyden i `app/test/lyd/`. Forbrug logges i `testlyd/forbrug.json` |

Mapper: `app/` (PWA, tests i `app/test/`), `server/` (tests i `server/test/`), `e2e/` (browsertests), `scripts/` (tests i `scripts/test/`), `docs/`. Workflows: `tjek.yml`, `app.yml` ("Udgiv appen", `app/**`) og `server.yml` ("Udgiv serveren", `server/**`). Kun lokalt: `testlyd/`, `.vaerktoej/` (browsere, ffmpeg), `.superpowers/`, `arkiv/`. Appens offentlige adresse `/TransskriberinsAPP/` følger repoets navn, ikke mappen: den må aldrig ændres, for login og telefonernes lager hænger på den.

Googles grænser på Tier 1: Flash 1.000 kald/min og 10.000/dag, Transcribe 10 kald/min, 10.000 tokens/min og 100/dag. Indholdsfilteret kan ikke slås fra. Forsidens browsertests måler med Arial/Liberation Sans, så de også består med Linux' skrifter på GitHub.

## Kommandoer

```
npm test                     # alle unit-tests
npm run e2e                  # hele forløbet i Chromium med falsk login og falsk Gemini
npm run lokal                # lokal server på :4280
npm run tjek:hemmeligheder   # finder nøgler og interne dokumenter i git
node --env-file=.env scripts/proev/proev-referat.js testlyd/x.txt --pdf .   # rigtig Gemini, koster penge
```

## Udgivelse

- Push til `main` udgiver straks: `app/` til GitHub Pages og `server/` til Cloud Run. Begge kører hele testsuiten først.
- Arbejd på en separat gren, og push først, når alt er testet.
- Ændrer en opgave både server og app, skal serveren udgives først. Vent, til "Udgiv serveren" er grøn.
- Arbejdsgrenen hedder `forbedringer`. Den udgives med `git push origin forbedringer:main`.

## Arbejdsform

- Skills: brainstorming → writing-plans → executing-plans med test først i hver opgave og én uafhængig gennemgang til sidst.
- Små commits. Aldrig `git push --force`.
- Kør tests og se resultatet, før noget kaldes færdigt.
- Spørg før: push, oprettelse i Google Cloud, alt der koster penge eller kræver IT.
- Sprog: brugerflade og dokumentation på dansk.
- Tilføj ikke funktioner uden aftale.
