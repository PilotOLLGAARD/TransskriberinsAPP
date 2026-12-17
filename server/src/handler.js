'use strict';

const { Transform, pipeline } = require('node:stream');
const { GeminiFejl, erBlokeret, fejltype } = require('./gemini.js');
const { laesType } = require('./typer.js');
const { lavEmne, lavHtml } = require('./besked.js');
const wordDel = require('./docx.js');
const {
  laesAfsnit, skalerTider, delLangeAfsnit, delLangeAfsnitIDele, harTider, samletTekst, lavBilag,
} = require('./afsnit.js');
const { samlDele, medTidsrum } = require('./samling.js');
const { lavJobs, laesJobId } = require('./jobs.js');

/** Bilaget med tidsrum i hul-teksterne. Hullerne tælles i rækkefølge hen over alle grupper. */
function medTidsrumIBilag(bilag, mangler) {
  let i = 0;
  return bilag.map((g) => ({
    ...g,
    afsnit: g.afsnit.map((a) => {
      const antal = String(a).split('[Dette afsnit kunne ikke transskriberes]').length - 1;
      const ud = medTidsrum(a, mangler.slice(i, i + antal));
      i += antal;
      return ud;
    }),
  }));
}

// Optagelser fra appen (mp4, webm) og uploadede lydfiler. Lyden sendes uændret til Google.
const FORMATER = new Set([
  'audio/mp4', 'audio/webm', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg',
  'audio/aac', 'audio/flac', 'audio/x-flac', 'audio/x-m4a', 'audio/m4a',
]);
const MAX_TITEL = 120;
// Længste optagelse i referat, PDF og Word: 4 timer (lange optagelser sendes i bidder).
const MAX_VARIGHED_SEK = 14400;
// Længste lydfil, der tages imod: 2½ time. Samme grænse som i appen (app/js/lydfil.js).
const MAX_UPLOAD_SEK = 9000;
const TIDLIGSTE_TIDSPUNKT = Date.UTC(2020, 0, 1);
const DAG_MS = 24 * 60 * 60 * 1000;
const MAX_REFERAT_BYTES = 2 * 1024 * 1024;
const MAX_DELE = 20;
// Bidder i alt i /referat: 4 timer, hvor alt er blokeret ned til 5-min.-bidder (ca. 50), plus afbrudte dele.
const MAX_BIDDER = 200;
// Referatet af en lang optagelse har sin egen kørsel og må tage længere tid end efter en transskription.
const REFERAT_DELE_TIMEOUT_MS = 150000;
const tidsfelt = (v) => Number.isFinite(v) && v >= 0;
const MARKOER = '\n\n[Optagelsen blev afbrudt her]\n\n';

/** Fjerner kontroltegn og afkorter i hele tegn, så en emoji aldrig deles. */
function renTitel(titel) {
  return [...String(titel).replace(/[\u0000-\u001f\u007f]/g, '').trim()].slice(0, MAX_TITEL).join('').trim();
}

/** Brugerens navn på optagelsen. Telefonen sender det URL-kodet, da headere kun må indeholde ASCII. */
function laesTitel(raa) {
  if (!raa) return '';
  try {
    return renTitel(decodeURIComponent(String(raa)));
  } catch {
    return '';
  }
}

function laesVarighed(raa) {
  if (raa === undefined || raa === '') return null;
  const n = Number(raa);
  return Number.isFinite(n) && n >= 0 && n <= MAX_VARIGHED_SEK ? n : null;
}

/** Varigheden til modelvalget. Uden loft: en uploadet fil over en time er stadig lang og skal til Flash. */
function laesVarighedTilModel(raa) {
  if (raa === undefined || raa === '') return null;
  const n = Number(raa);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function laesTidspunkt(raa) {
  const n = Number(raa);
  const nu = Date.now();
  return Number.isSafeInteger(n) && n >= TIDLIGSTE_TIDSPUNKT && n <= nu + DAG_MS ? n : nu;
}
const ADGANG_FEJL = { 401: 'login-kraeves', 403: 'ingen-adgang' };

function standardLog(o) {
  console.log(JSON.stringify(o));
}

function lavBytevagt(maks) {
  let antal = 0;
  const vagt = new Transform({
    transform(stykke, _kodning, faerdig) {
      antal += stykke.length;
      if (antal > maks) {
        vagt.overskredet = true;
        faerdig(new Error('for-mange-bytes'));
        return;
      }
      faerdig(null, stykke);
    },
  });
  vagt.overskredet = false;
  return vagt;
}

/** Delteksterne fra en afbrudt optagelse. null, hvis kroppen ikke er gyldig. */
function laesTekster(krop) {
  const tekster = krop?.tekster;
  if (!Array.isArray(tekster) || tekster.length < 1 || tekster.length > MAX_DELE) return null;
  if (!tekster.every((x) => typeof x === 'string')) return null;
  return tekster.map((x) => x.trim()).filter(Boolean);
}

/** Dele med bidder fra en lang optagelse eller flere filer. null, hvis kroppen ikke er gyldig. */
function laesDele(krop) {
  const dele = krop?.dele;
  if (!Array.isArray(dele) || dele.length < 1 || dele.length > MAX_BIDDER) return null;
  let antal = 0;
  for (const d of dele) {
    if (!d || typeof d !== 'object' || !Array.isArray(d.bidder) || !d.bidder.length) return null;
    if (d.filnavn !== undefined && typeof d.filnavn !== 'string') return null;
    if (d.varighedSek !== undefined && !tidsfelt(d.varighedSek)) return null;
    antal += d.bidder.length;
    for (const b of d.bidder) {
      if (!b || typeof b !== 'object' || typeof b.tekst !== 'string') return null;
      if (![b.startSek, b.overlapSek, b.varighedSek].every(tidsfelt)) return null;
      if (b.afsnit !== undefined && !(Array.isArray(b.afsnit)
        && b.afsnit.every((a) => a && typeof a.tekst === 'string' && (a.sek === null || tidsfelt(a.sek))))) return null;
    }
  }
  if (antal > MAX_BIDDER) return null;
  return dele.map((d) => ({
    ...(d.filnavn ? { filnavn: renTitel(d.filnavn) } : {}),
    afbrudt: d.afbrudt === true,
    ...(d.varighedSek !== undefined ? { varighedSek: d.varighedSek } : {}),
    bidder: d.bidder.map((b) => ({
      startSek: b.startSek, overlapSek: b.overlapSek, varighedSek: b.varighedSek, tekst: b.tekst.trim(),
      ...(b.mangler === true ? { mangler: true } : {}),
      ...(b.afsnit ? { afsnit: b.afsnit.map((a) => ({ sek: a.sek, tekst: a.tekst.trim() })).filter((a) => a.tekst) } : {}),
    })),
  }));
}

/**
 * POST /transskriber og POST /referat. Virker med både node:http og node:http2 compat.
 * Adgangstjekket er det første, der sker, før kroppen læses.
 * /transskriber med x-kun-tekst: 1 giver kun teksten. /referat laver ét referat af flere delteksters.
 */
function lavHandler({
  konfig, tjekAdgang, gemini, referat, pdf, docx = wordDel, log = standardLog, job: jobValg = {},
}) {
  const jobs = lavJobs(jobValg);

  function sendJson(res, cors, status, krop) {
    res.writeHead(status, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(krop));
  }

  /** Et gemt svar ({ status, krop }) fra et job. */
  function sendGemt(res, cors, { status, krop }) {
    res.writeHead(status, { ...cors, 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(krop);
  }

  /**
   * Står i stedet for forbindelsen, mens et job arbejder: svaret samles her og gemmes, så det kan hentes igen.
   * Den lukker aldrig, så arbejdet fortsætter, også når telefonen mister forbindelsen (lavAfbryder afbryder ikke).
   */
  function lavOpsamler() {
    const o = {
      status: 500,
      krop: '',
      headersSent: false,
      writableEnded: false,
      writeHead(status) { o.status = status; o.headersSent = true; return o; },
      end(krop = '') { o.krop = String(krop); o.writableEnded = true; return o; },
      on() { return o; },
    };
    return o;
  }

  /**
   * Et job: arbejdet skriver til en opsamler, svaret gemmes kort i hukommelsen og sendes til telefonen,
   * hvis den stadig er forbundet. Er jobbet allerede startet (samme id), startes intet nyt: svaret gives, når det er klar.
   */
  async function medJob(req, res, cors, id, ejer, arbejde) {
    const findes = jobs.find(id, ejer);
    if (findes) {
      req.resume();
      return sendGemt(res, cors, await findes.loefte);
    }
    // Et id, en anden bruger har brugt, kan ikke bruges igen (et tilfældigt UUID gentages ikke i praksis).
    if (jobs.findes(id)) {
      req.resume();
      return sendJson(res, cors, 409, { fejl: 'job-findes' });
    }
    jobs.start(id, ejer);
    res.on('close', () => {
      // Telefonen lukkede forbindelsen før svaret: arbejdet fortsætter, og svaret gemmes til GET /job.
      if (!res.writableEnded) log({ haendelse: 'job-fortsat' });
    });
    const o = lavOpsamler();
    try {
      await arbejde(o);
    } catch (e) {
      const linje = { haendelse: 'uventet-fejl' };
      if (fejltype(e)) linje.fejltype = fejltype(e);
      log(linje);
    }
    if (!o.writableEnded) {
      o.status = 500;
      o.krop = JSON.stringify({ fejl: 'server-ikke-klar' });
    }
    const svar = { status: o.status, krop: o.krop };
    jobs.afslut(id, svar);
    try {
      if (!res.writableEnded && !res.destroyed && !res.stream?.destroyed) sendGemt(res, cors, svar);
    } catch { /* forbindelsen er lukket; svaret er gemt */ }
  }

  /** GET /job/<id>: svaret, når jobbet er færdigt (venter højst kort), 202 mens det kører, 404 når det ikke findes. */
  async function hentJob(req, res, cors, sti, ejer) {
    const id = laesJobId(sti.slice('/job/'.length));
    const job = id ? jobs.find(id, ejer) : null;
    if (!job) {
      log({ haendelse: 'job-ukendt' });
      return sendJson(res, cors, 404, { fejl: 'ukendt-job' });
    }
    const stop = new AbortController();
    res.on('close', () => stop.abort());
    const svar = await jobs.vent(job, stop.signal);
    if (!svar) return sendJson(res, cors, 202, { status: 'koerer' });
    log({ haendelse: 'job-hentet' });
    return sendGemt(res, cors, svar);
  }

  /** Afviser en anmodning og logger hvorfor, kun med en fast grund og status. */
  function afvis(res, cors, status, grund, fejl = 'kan-ikke-behandles') {
    log({ haendelse: 'anmodning-afvist', grund, status });
    return sendJson(res, cors, status, { fejl });
  }

  /** Referat, PDF og mail af en tekst. Fælles for én optagelse og flere dele. */
  async function lavResultat({
    tekst, afsnit, titel, type, varighedSek, tidspunkt, signal, dele = [], huller = 0, mangler = [], timeoutMs, kilde,
  }, spor) {
    log({ haendelse: 'referat-kald' });
    spor.trin = 'referat';
    // Emnerne bruges kun til bilaget i PDF og Word. Appen får dem ikke.
    const { emner = [], ...r } = await referat.lav({
      tekst, titel, type, varighedSek, signal, ...(afsnit ? { afsnit } : {}), ...(timeoutMs ? { timeoutMs } : {}),
    });
    spor.trin = 'pdf';
    // Referatet og talkontrollen fik hul-teksten uden tal. Bilag, mail og app får tidsrummet.
    const bilag = lavBilag(afsnit || [], emner, dele);
    const visTekst = medTidsrum(tekst, mangler);
    const indhold = {
      titel: r.titel, tidspunkt, varighedSek, referat: r, tekst: visTekst,
      bilag: bilag && mangler.length ? medTidsrumIBilag(bilag, mangler) : bilag,
      ...(mangler.length ? { mangler } : {}),
    };
    const fil = await pdf.lavPdf(indhold);
    const filnavn = pdf.filnavn({ titel: r.titel, tidspunkt });
    // Appen sender kun Word-dokumentet. PDF'en er reserve (fejlet Word) og til ældre apps.
    const word = lavWord(indhold, filnavn);
    // Ét anonymt tal pr. note med referat til brugsoverblikket. Kun faste koder.
    log({ haendelse: 'referat-faerdig', kilde });
    return {
      tekst: visTekst,
      titel: r.titel,
      type: r.type,
      referat: r,
      pdf: fil.toString('base64'),
      filnavn,
      ...word,
      emne: lavEmne({ type: r.type, titel: r.titel, tidspunkt }),
      html: lavHtml({ titel: r.titel, referat: r, medWord: Boolean(word.docx), huller, mangler }),
      // Et stykke, der ikke kunne transskriberes: appen viser det på trin-skærmen og ved referatet.
      ...(huller > 0 ? { huller } : {}),
      ...(mangler.length ? { mangler } : {}),
    };
  }

  /** Word-udgaven med samme navn som PDF'en. Fejler den, sendes referatet med PDF alene. */
  function lavWord(indhold, filnavn) {
    try {
      return {
        docx: docx.lavDocx(indhold).toString('base64'),
        docxFilnavn: `${filnavn.replace(/\.pdf$/i, '')}.docx`,
      };
    } catch {
      log({ haendelse: 'docx-fejl' });
      return {};
    }
  }

  /**
   * Logger kun koder og tal: trin, Googles HTTP-status og faste fejlkode (fx RESOURCE_EXHAUSTED)
   * og fejlens navn. Googles egen besked kun renset (googleBesked), aldrig fejlens øvrige tekst.
   */
  function logFejl(e, trin) {
    const geminiFejl = e instanceof GeminiFejl;
    const kode = geminiFejl ? e.kode : 'tjeneste';
    const linje = { haendelse: 'gemini-fejl', kode, trin: (geminiFejl && e.trin) || trin };
    if (geminiFejl && Number.isInteger(e.status)) linje.googleStatus = e.status;
    if (geminiFejl && e.googleKode) linje.googleKode = e.googleKode;
    // Fast kode for Googles grund til en 400 (fx fil-ikke-klar, lyd). Aldrig beskeden.
    if (geminiFejl && e.googleGrund) linje.googleGrund = e.googleGrund;
    // Googles egen besked ved 400, renset for citeret tekst, mails, nøgler og adresser (gemini.js).
    if (geminiFejl && e.googleBesked) linje.googleBesked = e.googleBesked;
    const type = geminiFejl ? e.fejltype : fejltype(e);
    if (type) linje.fejltype = type;
    log(linje);
    return kode;
  }

  function sendFejl(res, cors, e, trin) {
    const kode = logFejl(e, trin);
    // Googles filter: appen deler bidden i mindre stykker. Ældre apps læser 422 som før.
    if (kode === 'format' && erBlokeret(e)) return sendJson(res, cors, 422, { fejl: 'blokeret' });
    if (kode === 'format') return sendJson(res, cors, 422, { fejl: 'kan-ikke-behandles' });
    if (kode === 'noegle') return sendJson(res, cors, 500, { fejl: 'server-ikke-klar' });
    if (kode === 'kvote') return sendJson(res, cors, 503, { fejl: 'kvote' });
    return sendJson(res, cors, 502, { fejl: 'tjeneste' });
  }

  function lavAfbryder(res) {
    const afbryd = new AbortController();
    // writableFinished er true på en nulstillet HTTP/2-strøm, så det kan ikke bruges her.
    res.on('close', () => {
      if (!res.writableEnded) afbryd.abort();
    });
    return afbryd;
  }

  async function referatAfDele(req, res, cors) {
    if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
      return afvis(res, cors, 415, 'forkert-format');
    }
    const bytes = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return afvis(res, cors, 411, 'mangler-laengde');
    if (bytes > MAX_REFERAT_BYTES) return afvis(res, cors, 413, 'for-stor');

    const afbryd = lavAfbryder(res);
    const dele = [];
    try {
      for await (const d of req.pipe(lavBytevagt(bytes))) dele.push(d);
    } catch {
      return afvis(res, cors, 413, 'for-mange-bytes');
    }
    let krop;
    try {
      krop = JSON.parse(Buffer.concat(dele).toString('utf8'));
    } catch {
      return afvis(res, cors, 400, 'ugyldig-json');
    }
    const spor = { trin: 'referat' };
    const faelles = {
      titel: typeof krop?.titel === 'string' ? renTitel(krop.titel) : '',
      type: laesType(krop?.type),
      varighedSek: laesVarighed(krop?.varighedSek),
      tidspunkt: laesTidspunkt(krop?.optaget),
      signal: afbryd.signal,
      timeoutMs: REFERAT_DELE_TIMEOUT_MS,
    };
    if (krop && 'dele' in krop) {
      const dele = laesDele(krop);
      if (!dele) return afvis(res, cors, 400, 'ugyldige-dele');
      const samlet = samlDele(dele);
      // Kun huller eller ingen tale: intet referat, appen viser "ingen tale" som før.
      if (!samlet.tekst.trim() || samlet.huller === dele.reduce((n, d) => n + d.bidder.length, 0)) return sendJson(res, cors, 200, { tekst: '' });
      const varighed = faelles.varighedSek ?? (samlet.varighedSek !== null ? laesVarighed(samlet.varighedSek) : null);
      // Delenes starter regnes om, når et langt afsnit deles, så overskrifterne bliver ved den rigtige fil.
      let { afsnit, dele: delStarter } = samlet;
      try {
        ({ afsnit, dele: delStarter } = delLangeAfsnitIDele(samlet.afsnit, varighed, samlet.dele));
      } catch { /* bilaget får afsnittene, som de er */ }
      try {
        return sendJson(res, cors, 200, await lavResultat({
          ...faelles, kilde: 'referat', varighedSek: varighed, tekst: samlet.tekst, afsnit, dele: delStarter, huller: samlet.huller, mangler: samlet.mangler,
        }, spor));
      } catch (e) {
        return sendFejl(res, cors, e, spor.trin);
      }
    }

    const tekster = laesTekster(krop);
    if (!tekster) return afvis(res, cors, 400, 'ugyldige-tekster');
    if (!tekster.length) return sendJson(res, cors, 200, { tekst: '' });

    try {
      sendJson(res, cors, 200, await lavResultat({
        ...faelles,
        kilde: 'referat',
        tekst: tekster.join(MARKOER),
      }, spor));
    } catch (e) {
      sendFejl(res, cors, e, spor.trin);
    }
  }

  function lavCors(req) {
    const cors = {};
    if (konfig && req.headers.origin === konfig.tilladtOprindelse) {
      cors['access-control-allow-origin'] = konfig.tilladtOprindelse;
      cors.vary = 'Origin';
    }
    return cors;
  }

  async function behandl(req, res, cors) {

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'access-control-allow-methods': 'GET, POST',
        'access-control-allow-headers': 'authorization, content-type, x-titel, x-type, x-varighed, x-optaget, x-kun-tekst, x-referat-mangler, x-afsnit, x-smaabidder, x-reserve, x-job',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }

    const sti = new URL(req.url, 'http://x').pathname;
    const erJob = sti.startsWith('/job/');
    if (sti !== '/transskriber' && sti !== '/referat' && !erJob) return sendJson(res, cors, 404, { fejl: 'ikke-fundet' });
    if (req.method !== (erJob ? 'GET' : 'POST')) return sendJson(res, cors, 405, { fejl: 'forkert-metode' });
    if (!konfig) return afvis(res, cors, 500, 'konfiguration-mangler', 'server-ikke-klar');

    const adgang = await tjekAdgang(req.headers.authorization);
    if (!adgang.ok) {
      log({ haendelse: 'adgang-afvist', grund: adgang.grund, status: adgang.status });
      return sendJson(res, cors, adgang.status, { fejl: ADGANG_FEJL[adgang.status] || 'tjeneste' });
    }

    const ejer = typeof adgang.bruger === 'string' ? adgang.bruger : '';
    if (erJob) return hentJob(req, res, cors, sti, ejer);
    const arbejde = (r) => (sti === '/referat' ? referatAfDele(req, r, cors) : transskriber(req, r, cors));
    // Med x-job gør serveren arbejdet færdigt, også hvis telefonen mister forbindelsen, og gemmer svaret kort.
    const jobId = laesJobId(req.headers['x-job']);
    if (jobId) return medJob(req, res, cors, jobId, ejer, arbejde);
    return arbejde(res);
  }

  /** POST /transskriber efter adgangstjekket. res kan være forbindelsen eller et jobs opsamler. */
  async function transskriber(req, res, cors) {
    // Over 2½ time afvises, før lyden læses. Appen afviser selv, når den kender varigheden.
    const varighed = laesVarighedTilModel(req.headers['x-varighed']);
    if (varighed !== null && varighed > MAX_UPLOAD_SEK) return afvis(res, cors, 413, 'for-lang', 'for-lang');

    const mime = String(req.headers['content-type'] || '');
    if (!FORMATER.has(mime.split(';')[0].trim().toLowerCase())) return afvis(res, cors, 415, 'forkert-format');

    const raaLaengde = req.headers['content-length'];
    const bytes = Number(raaLaengde);
    if (raaLaengde === undefined || !Number.isSafeInteger(bytes) || bytes <= 0) return afvis(res, cors, 411, 'mangler-laengde');
    if (bytes > konfig.maxBytes) return afvis(res, cors, 413, 'for-stor');

    const afbryd = lavAfbryder(res);
    const vagt = lavBytevagt(bytes);
    pipeline(req, vagt, () => {});

    // gemini-kald logges af Gemini-delen, som kender modellen.
    const spor = { trin: 'transskription' };
    try {
      // Appen kan selv dele denne bid i småbidder, hvis Googles filter blokerer den.
      const smaabidder = req.headers['x-smaabidder'] === '1';
      // Appen fik en tom tekst og beder om den anden model.
      const reserve = req.headers['x-reserve'] === '1';
      const { tekst: raa } = await gemini.transskriber(vagt, {
        bytes, mime, signal: afbryd.signal, varighedSek: varighed, smaabidder, reserve,
      });
      // Flashs tidspunkter deler kun bilaget op. Alt andet bruger teksten uden dem.
      const fraFlash = skalerTider(laesAfsnit(raa), varighed);
      // Appens tekst følger Flashs afsnit. Lange afsnit deles kun til referatets emner og bilaget.
      const tekst = samletTekst(fraFlash);
      // En del af en afbrudt optagelse: referatet laves først af alle dele via /referat.
      if (!tekst || req.headers['x-kun-tekst'] === '1') {
        // En bid af en lang optagelse: tiderne (rettet med bidens længde) samles i /referat.
        if (req.headers['x-afsnit'] === '1' && req.headers['x-kun-tekst'] === '1') return sendJson(res, cors, 200, { tekst, afsnit: fraFlash });
        return sendJson(res, cors, 200, { tekst });
      }
      // Transskriptionen er betalt: fejler delingen, bruges Flashs afsnit som de er.
      let afsnit = fraFlash;
      try {
        afsnit = delLangeAfsnit(fraFlash, varighed);
      } catch { /* bilaget får Flashs afsnit */ }
      if (harTider(fraFlash)) log({ haendelse: 'afsnit', fraFlash: fraFlash.length, efterDeling: afsnit.length });

      let resultat;
      try {
        resultat = await lavResultat({
          kilde: 'transskriber',
          tekst,
          afsnit,
          titel: laesTitel(req.headers['x-titel']),
          type: laesType(req.headers['x-type']),
          varighedSek: laesVarighed(req.headers['x-varighed']),
          tidspunkt: laesTidspunkt(req.headers['x-optaget']),
          signal: afbryd.signal,
        }, spor);
      } catch (e) {
        // En ældre app (fra før referatMangler) kender ikke svaret og får den gamle fejl.
        if (req.headers['x-referat-mangler'] !== '1') throw e;
        // Transskriptionen er betalt og lykkedes. Appen får teksten og laver kun referatet igen via /referat.
        logFejl(e, spor.trin);
        return sendJson(res, cors, 200, { tekst, referatMangler: true });
      }
      sendJson(res, cors, 200, resultat);
    } catch (e) {
      if (vagt.overskredet) return afvis(res, cors, 413, 'for-mange-bytes');
      sendFejl(res, cors, e, spor.trin);
    }
  }

  return async function handler(req, res) {
    let cors = {};
    try {
      cors = lavCors(req);
      await behandl(req, res, cors);
    } catch (e) {
      const linje = { haendelse: 'uventet-fejl' };
      if (fejltype(e)) linje.fejltype = fejltype(e);
      log(linje);
      if (!res.headersSent) {
        // Med CORS, så appen kan læse svaret og vise en fejl i stedet for "ingen forbindelse".
        res.writeHead(500, { ...cors, 'content-type': 'application/json' });
        res.end(JSON.stringify({ fejl: 'server-ikke-klar' }));
      }
    }
  };
}

module.exports = { lavHandler };
