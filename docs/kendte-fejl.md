# Kendte fejl

Fejl fundet ved gennemgangen 15. dec. 2026, som ikke er rettet endnu. Ingen af dem kan få en optagelse til at gå tabt: lyd slettes stadig kun ved Microsofts 202 eller brugerens Slet. De står med det vigtigste først i hver gruppe. Linjenumre er fra gennemgangen og kan have flyttet sig.

Klasser: **B** tekst kan mangle uden markering eller være opdigtet, **C** forkert eller uforståelig besked, **D** andet.

## Tekst, der kan mangle eller være opdigtet

### B4. En hel note (op til 35 min.) har ingen kontrol af oversprunget tale
- Kun bidder får `harSpring` (`app/js/forloeb.js`). Springer Flash fx 12 min. over i en note på 30 min., laves referat og Word uden hul og uden markering.
- Forslag: serveren kører samme springkontrol efter `laesAfsnit` (spring over 120 s og under 60 ord/min.) og svarer `{ tekst, afsnit, spring: true }`. Appen deler så noten i småbidder, som ved 422. Kræver ændring i både server og app (serveren først).

### B6. En bid med færre end tre tider godtages altid
- `harSpring` returnerer `false`, når der er under tre `[mm:ss]` (`app/js/forloeb.js`). En bid på 30 min., hvor Flash kun skrev to linjer, godtages.
- Forslag: regn også ord pr. minut alene (fx under 10 ord/min. i en bid over 5 min. = som tom), eller mål fra sidste tid til bidens slutning, også med 1-2 tider. Testenes `bidTekst` giver kun én tid og to ord og skal først gøres realistisk, ellers fejler omkring ti eksisterende tests.

### B7. Samlingen kan stadig tabe 15-32 ord i en særlig situation
- Når den eneste fælles ordrække er en gentagen frase, og resten af overlappet er skrevet helt forskelligt (`server/src/samling.js`). Syntetisk 1t30: 15-32 ord pr. kørsel, mod 64-96 før rettelsen. Almindelige forskelle (hvert 2.-12. ord) taber intet.
- Med rettelsen står mere tekst to gange ved bidovergange, hvor ingen fælles ordrække findes (16-51 ord pr. 1t30). Det er valgt: hellere to gange end tabt.
- Forslag: kræv, at ankerets tid i de to bidder ligger inden for fx 10 s af hinanden.

### B8. Intet værn mod opdigtet tekst, når Google ikke kan afkode lyden
- WAV med IMA-ADPCM gav ingen fejl hos Google, men 500-1.000 opdigtede ord ud fra 25 s lyd (afprøvet 15. dec. 2026). Den kodning afvises nu ved upload, men en anden ukendt kodning i en m4a eller en ødelagt fil kunne give det samme.
- Forslag: serveren afviser en tekst med over fx 400 ord/min. som ulæselig (som 422), så appen prøver småbidder og WAV. Opdigtet tekst i normalt tempo fanges ikke af det.
- Noter med IMA-ADPCM, der blev gemt før rettelsen, sendes stadig. De bør slettes og uploades igen som en anden fil.

## Beskeder

### C4. Googles filter beder brugeren trykke Prøv igen
- `besked('blokeret')` siger "Tryk Prøv igen", men serveren regner en blokering som varig. Et nyt forsøg koster og giver sandsynligvis samme svar. Skal afklares: skal beskeden pege på at optage igen eller kontakte nogen?

### C5. Udløbet login midt i en lang note giver "Du skal logge ind igen"
- Beviset hentes én gang pr. note (`app/js/forloeb.js`) og bruges til alle bidder og `/referat`. Udløber det undervejs, fejler noten med login, selvom et nyt bevis kunne hentes stille. Teksterne er gemt, så intet betales igen.
- Forslag: hent beviset pr. kald, og ved 401 hent et nyt og prøv én gang til.

### C6. Langsomt net under mailen giver "Mailen er måske allerede sendt"
- `app/js/mail.js` har én grænse på 30 s for hele kaldet, også uploaden af op til ca. 3,9 MB. Ved ca. 1 Mbit/s når uploaden ikke at blive færdig.
- Forslag: grænse efter størrelse (fx 30 s + 1 s pr. 50 KB), eller XHR med fremdrift: er uploaden ikke færdig, er mailen ikke sendt.

### C7. Microsoft 429 og 503 ventes ikke ud
- `app/js/mail.js` giver straks `mailFejl`. Trykker brugeren Prøv igen med det samme, rammes grænsen igen.
- Forslag: vent `Retry-After` (højst 30 s) og prøv én gang til.

### C8. Googles filter i andre former bliver "Google kunne ikke læse lyden" (formodning)
- `server/src/genforsoeg.js` (`laesGoogleFejl`): `error.status` vinder over `error.code`. Et svar med både `code: "safety"` og `status: "INVALID_ARGUMENT"` genkendes ikke som filteret.
- Forslag: læs begge felter, sammenlign uden store/små bogstaver mod de kendte filterkoder, log begge.

### C9. Filteret midt i et 200-svar behandles som midlertidig fejl (formodning)
- `server/src/gemini.js`: alt andet end `status: 'completed'` bliver `tjeneste`. Appen venter 20 og 60 s og prøver igen (betalt).
- Forslag: kig efter `block_reason`/`finish_reason` = SAFETY i svaret og giv `blokeret`.

## Andet

### D1. Hullet i bilaget lægges midt i et afsnit
- `server/src/afsnit.js` (`fortsaetter`/`saml`): hul-teksten slutter med "]" og tæller som en sætning, der fortsætter. Markeringen er der, men læses som en del af sætningen.
- Forslag: hul- og afbrudt-tekster står altid som eget afsnit.

### D2. To vinduer kan sende samme note to gange
- Åbnes appen i et andet vindue (Android: Chrome-fane og installeret app deler lager), bliver en igangværende afsendelse til "afbrudt", og Prøv igen der giver to transskriptioner og to mails. Optagelser har en Web Lock, afsendelser har ikke.
- Forslag: `navigator.locks.request('sender-' + id, { ifAvailable: true })` i behandl og sendTilMig; spring noten over, når låsen holdes et andet sted.

### D3. Fuldt lager under bidderne: alle bidder betales, og Prøv igen betaler dem igen
- `gem()` i `app/js/forloeb.js` sluger fejlen. Først `opdaterNote` fejler med `plads`.
- Forslag: fejler `gem()` med QuotaExceededError, stop efter de igangværende bidder.

### D4. Hukommelse ved store filer (formodning, ikke målt på telefon)
- `hentLyd` og `udsnit` i `app/js/lager.js` samler alle stykker med `getAll` i en ny Blob: ca. 2 × filens størrelse. WAV-trinnet afkoder en fil, der ikke kan klippes, i ét stykke (2½ time stereo 48 kHz er ca. 3,5 GB float). I Chromium på pc fejler afkodning af ogg på 100 min. og derover.
- Kommentaren øverst i `app/js/lager.js` er forældet (nævner Blob-udsnit).
- Forslag: mål med en WAV på 300 MB på en iPhone; send store filer i bidder; afkod kun bidder.

### D5. Cloud Runs 900 s kan lige akkurat overskrides
- Transskription højst 840 s, derefter sletning (op til 5 s pr. fil), referat (op til 50 s) og PDF/Word. Værst ca. 905 s, og den betalte transskription er tabt (lyden er der stadig).
- Forslag: giv referatet `min(50 s, 880 s - forløbet tid)`.

### D6. Noter gemt før rettelsen 15. dec. 2026 kan indeholde en ødelagt kopi
- iPhone gemte filens første bytes i stedet for hele filen (rettet). Noter gemt før rettelsen afvises af Google også efter opdateringen og skal uploades igen fra den oprindelige fil.

### D7. "fil-ikke-slettet status 403" efter en afbrudt upload
- Set én gang i loggen: en upload blev afbrudt, og sletningen af filnavnet gav 403. Sandsynligvis fordi filen aldrig blev oprettet hos Google. Bør bekræftes, så det ikke skjuler en fil, der ligger tilbage.

### D8. ALAC i fire timer er over 500 MiB
- iPhone Diktafon i "Lossless" fylder ca. 2-2,5 MB pr. min. Klippes i bidder, så det virker, men en ALAC-fil, der ikke kan klippes, kan ikke sendes.

## Lydformater

### F1. AMR i 3gp kan ikke afkodes til WAV
- Google læser AMR i 3gp (afprøvet 15. dec. 2026), så det virker normalt. Men afviser Google en bid alligevel, kan browseren ikke afkode AMR, så WAV-trinnet fejler, og noten ender som "Google kunne ikke læse lyden". Lyden er gemt. Rå `.amr` afvises ved upload som "ikke en lydfil".
- Forslag: ingen, før det ses i praksis.

### F2. En afkortet m4a uden (hel) moov godtages
- Varigheden er ukendt (tilladt), filen kan ikke klippes og sendes hel. Google afviser den, og beskeden er "Google kunne ikke læse lyden" og Prøv igen, som ikke hjælper.
- Forslag: en m4a, hvor `moov` mangler, afvises ved upload med "Filen er ikke hel. Del den igen fra telefonens app."

### F3. Omkodning antager 48 kHz for Ogg Vorbis og for m4a med fyld efter sidste kasse
- `lydensFormat` i `app/js/omkodning.js` kender kun Opus i Ogg (altid 48 kHz). Vorbis på 44,1 kHz opsamples (større WAV, intet tabt). En m4a, hvor `kasser()` kaster, får også 48 kHz; en 96 kHz-fil ville blive nedsamplet. Gælder kun WAV-trinnet for en fil sendt hel.
- Forslag: læs Vorbis' identifikationshoved og tolerer fyld efter sidste kasse.

### F4. iPhone Safari er ikke afprøvet med formaterne
- Playwright-WebKit på Windows har ingen lyd. Varighed, afkodning og WAV-trinnet er kun afprøvet i Chromium. Afkodning af en hel Ogg på 100 min. og derover fejler i Chromium på pc, og grænsen på en iPhone er sandsynligvis lavere (se D4).
- Forslag: prøv de syntetiske testfiler på en rigtig iPhone.

### F5. En m4a med to lydspor
- Over 35 min. tager bidderne kun det første lydspor (`app/js/opdeling/mp4.js`). Under 35 min. sendes filen hel, og Google læste kun det første spor: med en tone i spor 1 og tale i spor 2 kom der opdigtet tekst (afprøvet 15. dec. 2026, 25 s). Meget sjældent fra telefoner.
- Forslag: vælg lydsporet med tale, eller afvis filer med flere lydspor ved upload.

### F6. En video-mp4 under 35 min. sendes hel med videosporet
- Google læste en syntetisk Teams-mp4 med video (afprøvet 15. dec. 2026), men afviser Google en rigtig, går appen direkte til WAV uden at prøve en mp4 med kun lyd.
- Forslag: har filen andre spor end lyd, send en bid over hele længden (`lavBid`), som kun har lydsporet.

### F7. Ingen 4-timersgrænse efter klipningen
- Længden tælles nu fra rammerne ved upload, også når browseren ikke kan måle den. Men `planForDel` (`app/js/forloeb.js`) sammenligner ikke indeksets længde med 4 timer, så en gammel note uden længde går igennem.
- Forslag: giv `forLang` i `planForDel`, når indekset er over 4 timer.

### F8. Fragmenteret mp4 med base-data-offset og m4a med afskåret mdat
- Den første kan ikke klippes og sendes hel (højst 2½ time). Den anden har en længde i browseren, der er længere end lyden, og sendes hel med forkert længde i referatet. Uvist, hvilke apps der skriver sådan.

### F9. Små ting
- En tom fil fra del-menuen (Android) afvises i `app/sw.js` og får "ikke en lydfil" i stedet for "kunne ikke læses". Upload lydfil giver nu den rigtige besked.
- `ACCEPT` i `app/js/lydfil.js` mangler `.mp4`, `.3gp` og `.opus`, så filvælgeren kan gråne Teams-mp4 og 3gp ud (ikke afprøvet på telefon).
- En WAV med 6 kanaler giver WAV-bidder på 172 MB pr. 5 min.; kommentaren i `app/js/omkodning.js` siger højst ca. 86 MB.
