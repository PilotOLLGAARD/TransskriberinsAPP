import { API_URL, REFERAT_URL, JOB_URL, JOB } from './konfig.js';
import { TYPER } from './typer.js';

// Lidt over serverens egen grænse på 900 s, så serverens svar når frem først.
const TIDSGRAENSE_MS = 16 * 60 * 1000;
// Referat, Word og PDF af færdige tekster. Serveren giver et langt møde op til 150 s.
export const REFERAT_TIDSGRAENSE_MS = 4 * 60 * 1000;

// Står uploaden helt stille så længe, er forbindelsen død (fx uden dækning). Så kan noten prøves igen
// med det samme i stedet for at vente på TIDSGRAENSE_MS. Kun når telefonen selv melder fremdrift.
const STILLE_MS = 90 * 1000;

// Et job (fejlen 17. dec. 2026): mister telefonen forbindelsen, efter lyden er sendt (fx fordi skærmen låser, og iOS
// lukker forbindelsen), gør serveren arbejdet færdigt, og appen henter svaret med korte kald til GET /job/<id>.
// Serveren venter selv op til 20 s på svaret i hvert kald. Imellem netfejl ventes JOB.pauseMs.
const JOB_KALD_MS = 40 * 1000;
const JOB_MAKS_MS = TIDSGRAENSE_MS;
// Så mange gange må serveren sige, at jobbet ikke findes (en anden server, genstart), før noten sendes forfra.
const JOB_MAKS_UKENDT = 3;

export const FEJLTYPER = { 401: 'login', 403: 'adgang', 411: 'kanIkkeBehandles', 413: 'kanIkkeBehandles', 415: 'kanIkkeBehandles', 422: 'kanIkkeBehandles' };

/** Som AbortSignal.any, som først findes i Safari 17.4. Ældre telefoner får en håndlavet udgave. */
export function kombinerSignaler(signaler) {
  const liste = signaler.filter(Boolean);
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(liste);
  const ctrl = new AbortController();
  for (const s of liste) {
    if (s.aborted) {
      ctrl.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => ctrl.abort(s.reason), { once: true });
  }
  return ctrl.signal;
}

/** Som AbortSignal.timeout, som først findes i Safari 16 (iOS 15 har den ikke). */
export function tidsgraense(ms) {
  if (typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new DOMException('Tiden er gået', 'TimeoutError')), ms);
  // Som AbortSignal.timeout holder timeren ikke Node i live (kun i testene; browsere har ingen unref).
  t?.unref?.();
  return ctrl.signal;
}

/** Et tilfældigt job-id (UUID v4). crypto.randomUUID findes først i Safari 15.4. */
export function nyJobId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Den rigtige besked, når forbindelsen svigter: "Ingen forbindelse" kun, når telefonen selv siger, at den er uden net.
 * Ellers blev forbindelsen afbrudt (låst skærm, et net, der lukker lange forespørgsler, eller en fejl undervejs).
 */
function forbindelsesFejl() {
  return globalThis.navigator?.onLine === false ? 'net' : 'forbindelse';
}

const sov = (ms, signal) => new Promise((ok) => {
  const t = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true });
});

/**
 * Lytter efter, at appen kommer frem igen efter at have været skjult (låst skærm, en anden app).
 * Så kan en forespørgsel, iOS har sat på pause, være død uden at sige det. Giver en funktion, der stopper lytningen.
 */
function vedGenoptag(synlighed, kald) {
  if (!synlighed?.addEventListener) return () => {};
  let skjult = synlighed.visibilityState === 'hidden';
  const lyt = () => {
    if (synlighed.visibilityState === 'hidden') skjult = true;
    else if (skjult) kald();
  };
  synlighed.addEventListener('visibilitychange', lyt);
  return () => synlighed.removeEventListener('visibilitychange', lyt);
}

/**
 * Svaret på et job, som serveren arbejder på eller er færdig med (GET /job/<id>). Spørger igen, mens serveren svarer 202
 * ("kører"), og efter en netfejl (fx mens telefonen stadig er låst). Kaster SendFejl som sendLyd; findes jobbet ikke,
 * er fejlen forbindelse med ukendtJob: true, så noten kan sendes forfra.
 */
export async function hentJob(job, bevis, {
  signal, hent = (...a) => fetch(...a), pauseMs = JOB.pauseMs, maksMs = JOB_MAKS_MS, maksUkendt = JOB_MAKS_UKENDT,
  // Så mange netfejl i træk (ca. 30 s), før appen giver op og selv prøver igen senere (forloeb.js).
  maksNetfejl = JOB.maksNetfejl,
} = {}) {
  const slut = Date.now() + maksMs;
  let ukendt = 0;
  let netfejl = 0;
  while (Date.now() < slut) {
    if (signal?.aborted) throw new SendFejl('net');
    let svar;
    try {
      svar = await hent(`${JOB_URL}/${job}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${bevis}` },
        cache: 'no-store',
        signal: kombinerSignaler([tidsgraense(JOB_KALD_MS), signal]),
      });
    } catch {
      if (signal?.aborted) throw new SendFejl('net');
      // Uden net giver det ingen mening at spørge igen: "Ingen forbindelse" med det samme.
      if (globalThis.navigator?.onLine === false) throw new SendFejl('net');
      if (++netfejl >= maksNetfejl) throw new SendFejl(forbindelsesFejl());
      await sov(pauseMs, signal);
      continue;
    }
    netfejl = 0;
    // Serveren har selv ventet. En kort pause, så en server, der svarer straks, aldrig giver en løkke uden ophold.
    if (svar.status === 202) {
      await sov(Math.min(pauseMs, 500), signal);
      continue;
    }
    if (svar.status === 404) {
      if (++ukendt >= maksUkendt) throw Object.assign(new SendFejl(forbindelsesFejl()), { ukendtJob: true });
      await sov(Math.min(pauseMs, 1000), signal);
      continue;
    }
    return laesSvar(svar);
  }
  throw new SendFejl(forbindelsesFejl());
}

export class SendFejl extends Error {
  constructor(type) {
    super(type);
    this.type = type;
  }
}

function metaHeadere({ titel, type, varighedMs, oprettet, kunTekst, afsnit, smaabidder, reserve, job } = {}) {
  // Appen forstår { tekst, referatMangler }: fejler referatet, laves kun det igen. Ældre apps får den gamle fejl.
  const h = { 'x-referat-mangler': '1' };
  // Serveren gør arbejdet færdigt, selvom forbindelsen lukkes, og svaret kan hentes med GET /job/<id>.
  if (job) h['x-job'] = job;
  // Headere må kun indeholde ASCII, så titlen sendes URL-kodet.
  if (typeof titel === 'string' && titel.trim()) {
    // Et halvt tegn må aldrig stoppe afsendelsen. Det erstattes, så encodeURIComponent ikke kaster.
    const hel = titel.trim();
    h['x-titel'] = encodeURIComponent(typeof hel.toWellFormed === 'function' ? hel.toWellFormed() : hel);
  }
  // Kun kendte typer, så headeren aldrig kan indeholde andet end en nøgle.
  if (TYPER.includes(type)) h['x-type'] = type;
  if (Number.isFinite(varighedMs)) h['x-varighed'] = String(Math.round(varighedMs / 1000));
  if (Number.isFinite(oprettet)) h['x-optaget'] = String(oprettet);
  // En del af en afbrudt optagelse: kun teksten. Referatet laves af alle dele via /referat.
  if (kunTekst) h['x-kun-tekst'] = '1';
  // En bid af en lang optagelse: serveren giver også afsnittene med tider, så /referat kan samle dem.
  if (kunTekst && afsnit) h['x-afsnit'] = '1';
  // Appen kan dele bidden i småbidder, hvis Googles filter blokerer den. Så venter serveren med Transcribe.
  if (kunTekst && smaabidder) h['x-smaabidder'] = '1';
  // En bid eller en hel optagelse, der kom tom tilbage: serveren prøver den anden model (Transcribe, inden for dens grænse).
  if (reserve) h['x-reserve'] = '1';
  return h;
}

/**
 * Som fetch, men med XMLHttpRequest, som kan melde, når hele lyden er sendt (vedSendt),
 * og hvor meget der er sendt undervejs (vedFremdrift(sendt, ialt) i bytes).
 * fetch kan ikke vise fremdrift for upload i alle browsere.
 */
export function hentMedFremdrift(url, {
  method, headers, body, signal, vedSendt, vedFremdrift, stilleMs = STILLE_MS, genoptag = false, synlighed = globalThis.document,
}, Xhr = globalThis.XMLHttpRequest) {
  if (typeof Xhr !== 'function') return fetch(url, { method, headers, body, signal });
  return new Promise((ok, fejl) => {
    const x = new Xhr();
    // Præcis én melding. Melder telefonen ikke selv, at lyden er sendt, meldes det, når svaret kommer.
    let meldt = false;
    // Vagten startes først ved den første melding om fremdrift og stoppes, når hele lyden er sendt.
    let vagt = null;
    const stopVagt = () => clearTimeout(vagt);
    const meldSendt = () => {
      stopVagt();
      if (meldt) return;
      meldt = true;
      vedSendt?.();
    };
    const afbryd = () => x.abort();
    // Med et job: kommer appen frem igen, efter lyden er sendt, afbrydes ventetiden, og svaret hentes med GET /job.
    // En forespørgsel, iOS har sat på pause, kan ellers hænge i op til 16 minutter.
    const stopGenoptag = genoptag ? vedGenoptag(synlighed, () => { if (meldt) afbryd(); }) : () => {};
    const faerdig = () => {
      stopVagt();
      stopGenoptag();
      signal?.removeEventListener('abort', afbryd);
    };
    x.open(method, url);
    for (const [navn, vaerdi] of Object.entries(headers)) x.setRequestHeader(navn, vaerdi);
    x.upload.addEventListener('load', meldSendt);
    x.upload.addEventListener('progress', (e) => {
      if (e.lengthComputable && e.total > 0) {
        // Kun til visning. En fejl her må aldrig stoppe afsendelsen.
        try { vedFremdrift?.(e.loaded, e.total); } catch { /* ignoreres */ }
      }
      if (e.lengthComputable && e.loaded >= e.total) {
        meldSendt();
        return;
      }
      if (meldt) return;
      stopVagt();
      vagt = setTimeout(afbryd, stilleMs);
    });
    x.onload = () => {
      faerdig();
      meldSendt();
      ok({ ok: x.status >= 200 && x.status < 300, status: x.status, json: async () => JSON.parse(x.responseText) });
    };
    x.onerror = () => { faerdig(); fejl(new TypeError('netværk')); };
    x.onabort = () => { faerdig(); fejl(new DOMException('afbrudt', 'AbortError')); };
    if (signal?.aborted) {
      fejl(new DOMException('afbrudt', 'AbortError'));
      return;
    }
    signal?.addEventListener('abort', afbryd, { once: true });
    x.send(body);
  });
}

/**
 * Sender originallyden. Svaret er { tekst } og, når der var tale, også titel, referat, pdf og filnavn.
 * vedSendt kaldes, når hele lyden er sendt, og vedFremdrift(sendt, ialt) undervejs. signal afbryder (fx når brugeren sletter optagelsen).
 * Kaster SendFejl med typen, appen skal vise.
 */
export async function sendLyd(lyd, mime, bevis, meta = {}, hent = hentMedFremdrift, {
  vedSendt, vedFremdrift, signal, hentJobKald, pauseMs,
} = {}) {
  const signaler = [tidsgraense(TIDSGRAENSE_MS), ...(signal ? [signal] : [])];
  let sendt = false;
  let svar;
  try {
    svar = await hent(API_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${bevis}`, 'content-type': mime, ...metaHeadere(meta) },
      body: lyd,
      signal: kombinerSignaler(signaler),
      vedSendt: () => { sendt = true; vedSendt?.(); },
      vedFremdrift,
      genoptag: Boolean(meta.job),
    });
  } catch {
    if (signal?.aborted) throw new SendFejl('net');
    // Lyden nåede frem, men svaret gjorde ikke: serveren arbejder videre, og svaret hentes uden at sende lyden igen.
    if (meta.job && sendt) return hentJob(meta.job, bevis, { signal, ...(hentJobKald ? { hent: hentJobKald } : {}), ...(pauseMs ? { pauseMs } : {}) });
    throw new SendFejl(forbindelsesFejl());
  }
  return laesSvar(svar);
}

async function laesSvar(svar) {
  if (!svar.ok) {
    // Googles grænse for i dag er nået (fx 100 kald om dagen). Serveren siger det med fejlkoden kvote.
    // En lydfil over 2½ time afvises med for-lang.
    const fejl = await svar.json().then((k) => k?.fejl, () => null);
    // Googles filter afviste lyden: en lang optagelse prøver bidden i mindre stykker.
    const kendte = { kvote: 'kvote', 'for-lang': 'forLangUdelt', blokeret: 'blokeret' };
    throw new SendFejl(kendte[fejl] || FEJLTYPER[svar.status] || 'tjeneste');
  }
  try {
    const krop = await svar.json();
    if (typeof krop.tekst === 'string') return krop;
  } catch { /* Et ulæseligt svar behandles som en fejl hos tjenesten. */ }
  throw new SendFejl('tjeneste');
}

/**
 * Ét referat af delteksterne fra en afbrudt optagelse. Intet lyd sendes.
 * Svaret er som fra sendLyd: tekst, titel, referat, pdf, filnavn, emne og html.
 */
export async function sendReferat({ tekster, dele, titel, type, varighedMs, oprettet, job }, bevis, hent = (...a) => fetch(...a), {
  signal, hentJobKald, pauseMs,
} = {}) {
  // dele: bidder med tider fra en lang optagelse eller flere filer. tekster: dele af en afbrudt optagelse (før).
  const krop = dele ? { dele } : { tekster };
  if (typeof titel === 'string') krop.titel = titel;
  if (typeof type === 'string') krop.type = type;
  if (Number.isFinite(varighedMs)) krop.varighedSek = Math.round(varighedMs / 1000);
  if (Number.isFinite(oprettet)) krop.optaget = oprettet;
  let svar;
  // Med et job: kommer appen frem igen efter at have været skjult, hentes svaret med GET /job i stedet for at vente.
  const genoptaget = new AbortController();
  const stopGenoptag = job ? vedGenoptag(globalThis.document, () => genoptaget.abort()) : () => {};
  try {
    svar = await hent(REFERAT_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${bevis}`, 'content-type': 'application/json', ...(job ? { 'x-job': job } : {}) },
      body: JSON.stringify(krop),
      signal: kombinerSignaler([tidsgraense(REFERAT_TIDSGRAENSE_MS), signal, genoptaget.signal]),
    });
  } catch {
    if (signal?.aborted) throw new SendFejl('net');
    if (job) return hentJob(job, bevis, { signal, ...(hentJobKald ? { hent: hentJobKald } : {}), ...(pauseMs ? { pauseMs } : {}) });
    throw new SendFejl(forbindelsesFejl());
  } finally {
    stopGenoptag();
  }
  // Et afvist format er ikke lydens skyld. Optagelsen kan sendes igen.
  // Heller ikke for stor, uden længde eller i forkert format (411, 413, 415): der sendes ingen lyd. "Google kunne ikke
  // læse lyden" ville være forkert, og Prøv igen ville sende de ulæselige bidder igen.
  if ([400, 411, 413, 415].includes(svar.status)) throw new SendFejl('tjeneste');
  return laesSvar(svar);
}
