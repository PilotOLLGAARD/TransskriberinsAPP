// Kun brugerflade. Logikken ligger i forloeb.js og optager.js.

import { BESKEDER, besked, lidtPlads } from './beskeder.js';
import { APP_VERSION, ENTRA, LOKAL } from './konfig.js';
import { ADVARSEL_EMNE, MAKS_TEGN, lavAdvarselTekst, lavFeedbackKoe, renFeedback, sendFeedback, telefonType } from './feedback.js';
import { lavForloeb } from './forloeb.js';
import * as lager from './lager.js';
import { LoginKraevet, lavLogin, lavLokalLogin } from './login.js';
import {
  ACCEPT, MAKS_FILER, filerBesked, fjernDeltKopi, formaterMB, gemFil, gemFiler, hentDeltFil, kontrollerFil, kontrollerFiler, navnUdenEndelse,
} from './lydfil.js';
import { lavIndeks } from './opdeling/index.js';
import { lavLydkurve } from './lydkurve.js';
import { sendMail } from './mail.js';
import { lavNotifikationer } from './notifikation.js';
import { LAAS_PRAEFIKS, browserMedier, lavOptager } from './optager.js';
import { lavTilbage } from './tilbage.js';
import { FORTRYD_MS, STATUS, slettesOm } from './tilstand.js';
import { sendLyd, sendReferat, hentJob } from './transskribering.js';
import { typeNavn } from './typer.js';
import { lavVaagen } from './vaagen.js';
import { anslaaetSek, tilbageTekst } from './ventetid.js';

const EFTER_LOGIN = 'efterLogin';
const notifikationer = lavNotifikationer();

const login = LOKAL
  ? lavLokalLogin()
  : lavLogin({ msal: window.msal, entra: ENTRA, redirectUri: new URL('./', location.href).href });
const forloeb = lavForloeb({
  lager, login, sendLyd, sendMail, sendReferat,
  // Serverens svar på en afsendelse, hvor forbindelsen blev afbrudt (fejlen 17. dec. 2026).
  hentJob,
  aktivAndetSted: async (id) => (await optagelserAndetSted())?.has(id) ?? null,
  // Fremdriften vises på skærmen efter Send.
  vedAendring: () => { opdater().catch(() => {}); },
  vedUpload: (id, sendt, ialt) => visUpload(id, sendt, ialt),
  // En lang optagelse sendes i bidder. Skærmen viser, hvor mange der er færdige.
  vedBidder: (id, fremdrift) => visBidder(id, fremdrift),
  // Google kunne ikke læse lyd: Rasmus får en mail med tal og koder, før kollegerne kontakter ham.
  vedAdvarsel: (id, info) => advarRasmus(info),
});
// Lydkurven lytter med på den strøm, optagelsen bestiller. Derfor huskes den seneste strøm her.
const browser = browserMedier();
let sidsteStroem = null;
const medier = {
  ...browser,
  getUserMedia: async (krav) => {
    sidsteStroem = await browser.getUserMedia(krav);
    return sidsteStroem;
  },
};
// Kan en optagelse ikke klippes i bidder (fx et ukendt format), stopper den efter 59 min. som før.
const optager = lavOptager({
  lager,
  medier,
  kanDeles: async (id) => {
    const note = await lager.hentNote(id);
    return Boolean(note) && (await lavIndeks(await lager.lavKilde(id, 0), note.mime)) !== null;
  },
});
const kurve = lavLydkurve();
// Appens navn som overskrift. Den bløde bindestreg lader ordet dele sig som "Trans-skribering" ved meget stor tekst.
const APP_NAVN = 'Trans­skribering';
// Holder skærmen tændt, mens et referat sendes (app/js/vaagen.js).
const vaagen = lavVaagen();

const app = document.getElementById('app');
// Statuslinjens farve: én pr. tilstand på telefonen. Optageskærmen er mørk i begge.
const NAT = '#0f1a26';
const TEMA = [[document.getElementById('tema-lys'), '#f3f5f8'], [document.getElementById('tema-moerk'), NAT]];

const t = {
  visning: 'start', // start | optager | navn | tekst | fremdrift | tidligere | information | delt | filer | feedback
  feedbackTekst: '', // det, brugeren har skrevet i feedback, så det overlever en ny tegning
  senderFeedback: false,
  filListe: null, // [{ noegle, fil, kontrol }] de valgte lydfiler, før de gemmes som én note
  bidder: new Map(), // id -> { ialt, faerdige } for en lang optagelse, der sendes i bidder
  delt: null, // { fil, fjern } en lydfil fra del-menuen, der venter på brugerens svar
  noter: [],
  aabenNote: null,
  infoAaben: new Set(), // afsnit under Information, brugeren har foldet ud
  fraVisning: 'start', // skærmen, Læs vender tilbage til
  fremdriftNote: null, // noten, skærmen efter Send viser
  fortryd: null, // { id, tekst, timer } mens en sletning kan fortrydes
  navnNote: null,
  navnUdkast: null, // det, brugeren har skrevet på navneskærmen, så det overlever en ny tegning
  valgtNavn: '', // navnet skrevet på startskærmen, til optagelsen er startet
  besked: null, // { tekst, type: 'fejl' | 'ok' }
  igang: new Set(),
  startTid: 0,
  advarsel: false,
  starter: false,
  loginStatus: null, // 'ja' | 'nej' | null (ukendt). Login-boksen vises kun ved 'nej'.
  fornyer: false, // under et stille skift til Microsoft kan Optag ikke trykkes
  gemmerFil: false, // en valgt lydfil kontrolleres og gemmes på telefonen
  upload: new Map(), // id → { sendt, ialt } i bytes, mens lyden sendes. Kun i hukommelsen.
  trinTegnet: new Map(), // id → de trin, der allerede er vist som færdige, så fluebenet kun tegnes én gang
  startet: new Map(), // id → hvornår brugeren trykkede Send (eller Prøv igen), til ventetiden på trin-skærmen
};

let urTimer = null;

// Ikoner tegnet som streger, i samme stil som telefonens egne.
const IKONER = {
  mikrofon: '<rect x="9" y="2.5" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3.5"/>',
  send: '<path d="M21 3 10.5 13.5"/><path d="M21 3l-6.5 18-4-7.5L3 9.5z"/>',
  igen: '<path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v5h-5"/>',
  slet: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  advarsel: '<path d="M12 3.5 2.5 20h19z"/><path d="M12 10v4.5M12 17.2v.3"/>',
  tjek: '<path d="M4.5 12.5l5 5L19.5 7"/>',
  tekst: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/>',
  ur: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  del: '<path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 11v9h12v-9"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  tilbage: '<path d="M15 5l-7 7 7 7"/>',
  liste: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>',
  boble: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 4v-4h0A1.5 1.5 0 0 1 4 14.5z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.5"/>',
  upload: '<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M5 15v4.5h14V15"/>',
  fil: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5"/><path d="M10 17.5v-4l5-1v4"/><circle cx="9" cy="17.5" r="1.3"/><circle cx="14" cy="16.5" r="1.3"/>',
  // Telefonens egne knapper i vejledningen under Information.
  boelge: '<path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/>',
  mere: '<circle cx="12" cy="12" r="9"/><path d="M8 12h.01M12 12h.01M16 12h.01"/>',
  mappe: '<path d="M3 6.5h6l2 2.5h10v10.5H3z"/>',
  delAndroid: '<circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M8.2 10.8l7.6-4.4M8.2 13.2l7.6 4.4"/>',
  tilfoej: '<rect x="4" y="4" width="16" height="16" rx="4"/><path d="M12 8.5v7M8.5 12h7"/>',
  menu: '<path d="M12 5.5h.01M12 12h.01M12 18.5h.01" stroke-width="3"/>',
  // Listen over lydfiler: flyt op, flyt ned, fjern.
  op: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  ned: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  fjern: '<path d="M6 6l12 12M18 6 6 18"/>',
  // Pilen på et afsnit, der kan foldes ud.
  pil: '<path d="m6 9.5 6 6 6-6"/>',
};

function ikon(navn) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  el.setAttribute('viewBox', '0 0 24 24');
  el.setAttribute('fill', 'none');
  el.setAttribute('stroke', 'currentColor');
  el.setAttribute('stroke-width', '2');
  el.setAttribute('stroke-linecap', 'round');
  el.setAttribute('stroke-linejoin', 'round');
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = IKONER[navn];
  return el;
}

function h(navn, egenskaber = {}, ...boern) {
  const el = document.createElement(navn);
  for (const [k, v] of Object.entries(egenskaber)) {
    if (k === 'vedTryk') el.addEventListener('click', v);
    else if (k === 'klasse') el.className = v;
    else if (v !== undefined && v !== false) el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...boern.filter((b) => b !== null && b !== undefined));
  return el;
}

/** Optagelsens ur: 04:26, og over en time 1:04:26. */
function formaterTid(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const ss = String(s % 60).padStart(2, '0');
  if (s < 3600) return `${String(Math.floor(s / 60)).padStart(2, '0')}:${ss}`;
  return `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${ss}`;
}

function formaterDato(ms) {
  const dato = new Date(ms);
  const idag = new Date();
  const klokken = dato.toLocaleTimeString('da-DK', { hour: '2-digit', minute: '2-digit' });
  if (dato.toDateString() === idag.toDateString()) return `I dag kl. ${klokken}`;
  return `${dato.toLocaleDateString('da-DK', { weekday: 'long', day: 'numeric', month: 'short' })} kl. ${klokken}`;
}

// Kort vibration på Android ved start og stop. iPhone understøtter det ikke.
function maerkbar() {
  navigator.vibrate?.(12);
}

async function opdater() {
  // Noter, der er ved at blive slettet, vises ikke. De kan stadig fortrydes.
  // Ændringer, der ikke kunne gemmes (fx fuldt lager), vises alligevel, så intet hænger i "sender".
  // En lydfil, der stadig gemmes, vises heller ikke. Den er ikke hel endnu.
  t.noter = (await lager.alleNoter()).map(forloeb.medUgemt).filter((n) => !n.slettet && !(n.kilde === 'fil' && n.status === STATUS.OPTAGER));
  // En afsendelse, der fejlede på login, betyder, at man ikke er logget ind. En mulig dobbelt mail tæller ikke:
  // den venter på brugerens eget valg.
  if (t.noter.some((n) => n.fejlType === 'login' && !n.maaskeSendt)) t.loginStatus = 'nej';
  tegn();
}

/** Viser en fejl. En ukendt fejltype giver reservens tekst, aldrig en tom besked. */
function visFejl(noegle, reserve) {
  t.besked = { tekst: besked(noegle, reserve), type: 'fejl' };
}

/** Hvorfor en færdig note ikke blev mailet. */
function mailFejlTekst(note) {
  if (note.maaskeSendt) return BESKEDER.maaskeSendt;
  if (['login', 'plads', 'mailAfvist'].includes(note.fejlType)) return BESKEDER[note.fejlType];
  return BESKEDER.mailFejl;
}

// Handlinger

async function logInd(efterLogin) {
  if (!navigator.onLine) {
    visFejl('loginKraeverNet');
    tegn();
    return;
  }
  if (efterLogin) localStorage.setItem(EFTER_LOGIN, JSON.stringify(efterLogin));
  try {
    await login.logInd();
  } catch {
    localStorage.removeItem(EFTER_LOGIN);
    visFejl('net');
    tegn();
  }
}

async function optag() {
  if (t.starter || t.fornyer || optager.erAktiv()) return;
  // Første gang: lov til at give besked, hvis optagelsen stopper. Venter ikke, så optagelsen starter straks.
  notifikationer.bedOmTilladelse();
  t.starter = true;
  t.besked = null;
  // Nulstilles før start: optageren kan advare (fx om skærmen), før start er færdig.
  t.advarsel = false;
  tegn();
  try {
    nyDelStartet(await optager.start({ titel: t.valgtNavn.trim() }));
    maerkbar();
    // Navnet gælder kun denne optagelse. Det ligger nu på noten.
    t.valgtNavn = '';
    if (optager.erAktiv()) {
      kurve.start(sidsteStroem);
      t.visning = 'optager';
      t.startTid = Date.now();
      urTimer = setInterval(opdaterUr, 1000);
      advarOmPlads();
    }
  } catch (e) {
    visFejl(e?.type, 'kanIkkeOptage');
  } finally {
    t.starter = false;
  }
  await opdater();
}

/** Optager en ny del på en afbrudt note. Navnet fra navneskærmen gemmes først. */
async function fortsaetOptagelse(id) {
  if (t.starter || optager.erAktiv()) return;
  notifikationer.bedOmTilladelse();
  t.starter = true;
  t.besked = null;
  t.advarsel = false;
  try {
    if (t.visning === 'navn' && t.navnNote === id && t.navnUdkast !== null) {
      await lager.opdaterNote(id, { titel: [...t.navnUdkast.trim()].slice(0, 120).join('').trim() });
    }
    const note = await lager.hentNote(id);
    await optager.fortsaet(id);
    nyDelStartet(id);
    maerkbar();
    if (optager.erAktiv()) {
      kurve.start(sidsteStroem);
      t.visning = 'optager';
      // Uret fortsætter fra den samlede tid.
      t.startTid = Date.now() - (note?.varighedMs ?? 0);
      urTimer = setInterval(opdaterUr, 1000);
    }
  } catch (e) {
    visFejl(e?.type, 'kanIkkeOptage');
  } finally {
    t.starter = false;
  }
  await opdater();
}

function fortsaetKnap(id) {
  // type=button, så knappen ikke sender navneskærmens formular.
  return h('button', { type: 'button', klasse: 'tonet', vedTryk: () => fortsaetOptagelse(id), disabled: t.starter }, ikon('mikrofon'), 'Fortsæt optagelsen');
}

async function stop() {
  maerkbar();
  await optager.stop();
}

// Lydfil, brugeren allerede har. Ligger uden for #app, så den overlever, at skærmen tegnes,
// mens telefonens filvælger er åben.
const filVaelger = h('input', { type: 'file', id: 'lydfil', accept: ACCEPT, multiple: true, hidden: true, tabindex: '-1', 'aria-hidden': 'true' });
filVaelger.addEventListener('change', () => {
  const filer = [...filVaelger.files];
  // Så samme fil kan vælges igen.
  filVaelger.value = '';
  if (!filer.length) return;
  // Én fil: som før. Flere, eller en fil mere til listen: listen over lydfiler.
  if (filer.length > 1 || t.visning === 'filer') tilfoejFiler(filer);
  else modtagFil(filer[0]);
});
document.body.append(filVaelger);

function vaelgFil() {
  if (t.gemmerFil || t.starter || t.fornyer || optager.erAktiv()) return;
  t.besked = null;
  tegn();
  filVaelger.click();
}

/**
 * Kontrollerer filen og gemmer den på telefonen, før noget sendes. Derefter navneskærmen.
 * Feltet udfyldes med navnet fra forsiden eller filnavnet uden endelse.
 * Giver udfaldet: 'gemt' eller fejltypen (fx ikkeLydfil eller pladsTom).
 */
async function modtagFil(fil) {
  if (t.gemmerFil) return undefined;
  t.gemmerFil = true;
  t.besked = null;
  tegn();
  try {
    const kontrol = await kontrollerFil(fil);
    if (!kontrol.ok) {
      visFejl(kontrol.fejl);
      return kontrol.fejl;
    }
    const titel = [...(t.valgtNavn.trim() || navnUdenEndelse(kontrol.filnavn).trim())].slice(0, 120).join('');
    const id = await gemFil({ lager, fil, kontrol, titel, laas: medier.laas });
    t.valgtNavn = '';
    t.visning = 'navn';
    t.navnNote = id;
    t.navnUdkast = null;
    return 'gemt';
  } catch (e) {
    visFejl(e?.type, 'filKanIkkeLaeses');
    return e?.type || 'filKanIkkeLaeses';
  } finally {
    t.gemmerFil = false;
    await opdater().catch(() => tegn());
  }
}

/**
 * Lægger valgte filer i listen over lydfiler. Hver fil kontrolleres (format, størrelse og længde), men gemmes
 * først, når brugeren trykker Næste. En fil, der ikke kan bruges, nævnes med navn og kommer ikke på listen.
 */
async function tilfoejFiler(filer) {
  if (t.gemmerFil) return;
  t.gemmerFil = true;
  t.besked = null;
  tegn();
  try {
    const nye = [];
    const afviste = [];
    for (const fil of filer) {
      const kontrol = await kontrollerFil(fil);
      if (kontrol.ok) nye.push({ noegle: crypto.randomUUID(), fil, kontrol });
      else afviste.push({ navn: fil.name, fejl: kontrol.fejl });
    }
    const liste = [...(t.filListe ?? []), ...nye];
    // Hver fil, der ikke kom med, nævnes med navn: de afviste og dem over de 10.
    const tekst = filerBesked({ afviste, udeladte: liste.slice(MAKS_FILER).map(({ fil }) => fil.name) });
    if (tekst) t.besked = { tekst, type: 'fejl' };
    t.filListe = liste.slice(0, MAKS_FILER);
    if (t.filListe.length) t.visning = 'filer';
  } finally {
    t.gemmerFil = false;
    tegn();
  }
}

/** Flytter en fil op (-1) eller ned (+1). Rækkerne glider på plads, og fokus bliver på samme knap. */
function flytFil(i, retning) {
  const liste = t.filListe;
  const j = i + retning;
  if (!liste || j < 0 || j >= liste.length) return;
  const foer = new Map([...app.querySelectorAll('.fil-raekke')].map((el) => [el.dataset.noegle, el.getBoundingClientRect().top]));
  const fokus = document.activeElement?.getAttribute('aria-label');
  [liste[i], liste[j]] = [liste[j], liste[i]];
  tegn();
  const rolig = matchMedia('(prefers-reduced-motion: reduce)').matches;
  for (const el of app.querySelectorAll('.fil-raekke')) {
    const fra = foer.get(el.dataset.noegle);
    const delta = fra === undefined ? 0 : fra - el.getBoundingClientRect().top;
    if (delta && !rolig) el.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
  }
  const knapNu = fokus && [...app.querySelectorAll('.ikon-knap')].find((b) => b.getAttribute('aria-label') === fokus);
  (knapNu && !knapNu.disabled ? knapNu : app.querySelector('.fil-liste'))?.focus();
}

function fjernFil(i) {
  t.filListe?.splice(i, 1);
  if (!t.filListe?.length) {
    filerTilForsiden();
    return;
  }
  tegn();
}

/** Tilbage fra listen: intet er gemt, så listen glemmes. */
function filerTilForsiden() {
  t.filListe = null;
  tilForsiden();
}

/** Gemmer filerne som én note i den valgte rækkefølge og åbner navneskærmen. */
async function gemValgteFiler() {
  const liste = t.filListe;
  if (t.gemmerFil || !liste?.length) return;
  t.gemmerFil = true;
  t.besked = null;
  tegn();
  try {
    const kendte = new Map(liste.map(({ fil, kontrol }) => [fil, kontrol.varighedMs]));
    const samlet = await kontrollerFiler(liste.map(({ fil }) => fil), { laesVarighed: async (fil) => kendte.get(fil) });
    if (!samlet.ok) {
      visFejl(samlet.fejl);
      return;
    }
    const titel = [...(t.valgtNavn.trim() || navnUdenEndelse(liste[0].kontrol.filnavn).trim())].slice(0, 120).join('');
    const id = await gemFiler({ lager, filer: liste.map(({ fil, kontrol }) => ({ fil, kontrol })), titel, laas: medier.laas });
    t.filListe = null;
    t.valgtNavn = '';
    t.visning = 'navn';
    t.navnNote = id;
    t.navnUdkast = null;
  } catch (e) {
    visFejl(e?.type, 'filKanIkkeLaeses');
    // Den fil, der ikke kunne læses, nævnes med navn.
    if (e?.filnavn) t.besked.tekst = `${e.filnavn}: ${t.besked.tekst}`;
  } finally {
    t.gemmerFil = false;
    await opdater().catch(() => tegn());
  }
}

/**
 * En lydfil fra del-menuen på Android, lagt af service workeren. Den gemmes straks, og navneskærmen åbnes,
 * som ved Upload lydfil. Enhver side kan sende en fil dertil, men intet sendes, før brugeren selv trykker Send.
 * Ligger kopien der stadig efter en fejl, prøves gemningen igen ved næste start.
 */
async function modtagDeltFil() {
  const svar = new URLSearchParams(location.search).get('delt');
  if (svar !== null) history.replaceState(null, '', location.pathname);
  const fejl = { 0: 'ikkeLydfil', plads: 'pladsTom', fejl: 'filKanIkkeLaeses' }[svar];
  let delt = null;
  try {
    delt = await hentDeltFil();
  } catch { /* Uden Cache Storage er der intet delt. */ }
  if (!delt) {
    if (fejl) {
      visFejl(fejl);
      tegn();
    }
    return;
  }
  t.delt = delt;
  t.besked = null;
  t.visning = 'delt';
  tegn();
  await gemDeltFil();
}

/** Den delte fil kontrolleres og gemmes som en valgt lydfil. Også Prøv igen efter en fejl. */
async function gemDeltFil() {
  if (!t.delt || t.gemmerFil) return;
  t.delt.fejl = null;
  await afslutDelt(await modtagFil(t.delt.fil));
}

/** Til forsiden efter en fejl: kopien bliver liggende, så gemningen prøves igen ved næste start. */
function delTilForsiden() {
  if (t.gemmerFil) return;
  t.delt = null;
  t.besked = null;
  t.visning = 'start';
  tegn();
}

function annullerDelt() {
  if (t.gemmerFil) return;
  t.besked = null;
  afslutDelt('annulleret').catch(() => {});
}

/**
 * Fjerner den midlertidige kopi, når den ikke skal bruges igen. Ved fuldt lager og læsefejl bliver den,
 * og skærmen viser fejlen med Prøv igen og Annullér.
 */
async function afslutDelt(udfald) {
  if (udfald === undefined || !t.delt) return;
  if (!fjernDeltKopi(udfald)) {
    t.delt.fejl = udfald;
    tegn();
    return;
  }
  const delt = t.delt;
  t.delt = null;
  if (t.visning === 'delt') t.visning = 'start';
  await delt?.fjern().catch(() => {});
  tegn();
}

/**
 * Hvor meget af lyden der er sendt. Første melding tegner skærmen. Derefter rettes kun tekst og linje,
 * så spinneren ikke starter forfra ved hver melding.
 */
function visUpload(id, sendt, ialt) {
  t.upload.set(id, { sendt, ialt });
  // En lang optagelse viser bidder i stedet for procent.
  if (t.bidder.get(id)?.ialt > 1) return;
  if (t.visning !== 'fremdrift' || t.fremdriftNote !== id) return;
  const felt = document.getElementById('upload');
  const bar = felt?.querySelector('.bar');
  if (!bar) {
    tegn();
    return;
  }
  const v = uploadVaerdier(t.upload.get(id));
  felt.querySelector('.trin-titel').textContent = v.titel;
  felt.querySelector('.trin-tekst').textContent = v.tekst;
  bar.setAttribute('aria-valuenow', String(v.pct));
  bar.firstChild.style.transform = `scaleX(${v.pct / 100})`;
}

function uploadVaerdier({ sendt, ialt }) {
  const pct = Math.max(0, Math.min(100, Math.floor((sendt / ialt) * 100)));
  return { pct, titel: `Sender lyden … ${pct} %`, tekst: `${formaterMB(sendt)} af ${formaterMB(ialt)} MB. Hold appen åben.` };
}

/** En lang optagelse: hvor mange bidder der er transskriberet. */
function visBidder(id, fremdrift) {
  t.bidder.set(id, fremdrift);
  if (t.visning === 'fremdrift' && t.fremdriftNote === id) tegn();
}

/** Trinnet "Sender lyden" med procent, MB og linje, når telefonen melder fremdrift. iPhone gør det ikke altid. */
function uploadTrin(id) {
  const b = t.bidder.get(id);
  if (b?.ialt > 1) {
    const fyld = h('i');
    fyld.style.transform = `scaleX(${b.faerdige / b.ialt})`;
    const bar = h('div', { klasse: 'bar', role: 'progressbar', 'aria-label': 'Dele transskriberet', 'aria-valuemin': '0', 'aria-valuemax': String(b.ialt), 'aria-valuenow': String(b.faerdige) }, fyld);
    return trinPunkt('igang', `Transskriberer … ${b.faerdige} af ${b.ialt} dele`, 'Et langt møde kan tage nogle minutter. Hold appen åben.', { id: 'upload' }, bar);
  }
  const u = t.upload.get(id);
  if (!u) return trinPunkt('igang', 'Sender lyden …', null, { id: 'upload' });
  const v = uploadVaerdier(u);
  const fyld = h('i');
  fyld.style.transform = `scaleX(${v.pct / 100})`;
  const bar = h('div', { klasse: 'bar', role: 'progressbar', 'aria-label': 'Lyd sendt', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(v.pct) }, fyld);
  // Procenten læses ikke op ved hver melding. Linjen har værdien.
  return trinPunkt('igang', v.titel, v.tekst, { id: 'upload', 'aria-live': 'off' }, bar);
}

async function efterAfsendelse(id) {
  t.upload.delete(id);
  t.startet.delete(id);
  t.bidder.delete(id);
  const note = forloeb.medUgemt(await lager.hentNote(id));
  if (note?.status === STATUS.SENDT) t.besked = { tekst: `Referatet er sendt til ${login.brugerMail()}.`, type: 'ok' };
  await opdater();
  if (document.visibilityState === 'hidden') giVedAfsendelse(note);
}

/**
 * Blev referatet færdigt eller fejlede det, mens appen var skjult, får brugeren besked. Er appen fremme, står det
 * på skærmen. "Sendt" vises kun, når intet andet er i gang, så den ikke skjuler, at en anden note mangler.
 */
function giVedAfsendelse(note) {
  if (!note) return;
  if (note.status === STATUS.FEJL || note.fejlType) {
    // Har samme tag som "sendt". Den må ikke erstattes, før brugeren har set appen igen.
    fejletVist = true;
    notifikationer.vis('fejlet', note.id);
  } else if (note.status === STATUS.SENDT && !afsendelseIGang() && !fejletVist) {
    notifikationer.vis('sendt', note.id);
  }
}
let fejletVist = false;

function afsendelseIGang() {
  return t.igang.size > 0 || t.noter.some((n) => n.status === STATUS.SENDER || n.status === STATUS.SENDER_MAIL);
}

/** Laver referatet, hvis det mangler, og mailer det. Bruges af Prøv igen og Send igen. */
async function behandlOgSend(id) {
  t.igang.add(id);
  t.startet.set(id, Date.now());
  t.upload.delete(id);
  t.besked = null;
  await opdater().catch(() => {});
  try {
    await forloeb.behandlOgSend(id);
  } finally {
    t.igang.delete(id);
  }
  await efterAfsendelse(id);
}

async function navngivOgSend(id, titel) {
  t.visning = 'fremdrift';
  t.fremdriftNote = id;
  t.navnNote = null;
  t.navnUdkast = null;
  t.besked = null;
  t.igang.add(id);
  t.startet.set(id, Date.now());
  t.upload.delete(id);
  await opdater().catch(() => {});
  try {
    await forloeb.navngivOgSend(id, titel);
  } finally {
    t.igang.delete(id);
  }
  await efterAfsendelse(id);
}

function aabnNavn(id) {
  t.besked = null;
  t.visning = 'navn';
  t.navnNote = id;
  t.navnUdkast = null;
  tegn();
}

/** Logger kun ud af appen. Optagelser på telefonen bliver liggende. */
async function logUd() {
  await login.logUd().catch(() => {});
  t.loginStatus = 'nej';
  t.visning = 'start';
  tegn();
}

// Feedback til Rasmus. Sendes fra brugerens egen Outlook, som referatet. Intet går til serveren eller AI.

const feedbackKoe = lavFeedbackKoe({
  async send(f) {
    let bevis;
    try {
      bevis = await login.hentBevis('mail');
    } catch (e) {
      throw Object.assign(new Error(), { type: e instanceof LoginKraevet ? 'login' : 'net' });
    }
    await sendFeedback({ tekst: f.tekst, skrevet: f.skrevet, version: APP_VERSION, telefon: telefonType(), bevis });
  },
});

const FEEDBACK_SVAR = {
  sendt: { tekst: 'Tak! Din feedback er sendt til Rasmus.', type: 'ok' },
  net: { tekst: 'Ingen forbindelse. Din feedback er gemt og sendes, når du har net.', type: 'ok' },
  login: { tekst: 'Din feedback er gemt. Den sendes, når du har logget ind.', type: 'ok' },
  fejl: { tekst: 'Din feedback er gemt, men kunne ikke sendes lige nu. Den sendes af sig selv senere.', type: 'ok' },
};

// Advarsler til Rasmus (Google kunne ikke læse lyd). Samme vej som feedback, men i sin egen kø og kun med tal og koder.
const advarselKoe = lavFeedbackKoe({
  noegle: 'advarselKoe',
  async send(f) {
    let bevis;
    try {
      bevis = await login.hentBevis('mail');
    } catch (e) {
      throw Object.assign(new Error(), { type: e instanceof LoginKraevet ? 'login' : 'net' });
    }
    await sendFeedback({ tekst: f.tekst, skrevet: f.skrevet, emne: ADVARSEL_EMNE, version: APP_VERSION, telefon: telefonType(), bevis });
  },
});

/** Lægger advarslen i køen og sender den i baggrunden. Kaster aldrig og viser intet. */
function advarRasmus(info) {
  try {
    advarselKoe.tilfoej(lavAdvarselTekst(info));
  } catch { /* fuldt lager: advarslen er kun til Rasmus */ }
  advarselKoe.sendVentende().catch(() => {});
}

/** Sender gemt feedback og advarsler i baggrunden, fx når nettet kommer igen. Viser intet. */
function sendGemtFeedback() {
  if (feedbackKoe.antal()) feedbackKoe.sendVentende().catch(() => {});
  if (advarselKoe.antal()) advarselKoe.sendVentende().catch(() => {});
}

function feedbackKnap() {
  return h('button', { type: 'button', klasse: 'feedback-knap', vedTryk: aabnFeedback }, ikon('boble'), 'Giv feedback');
}

function aabnFeedback() {
  t.besked = null;
  t.visning = 'feedback';
  tegn();
}

async function sendFeedbackNu() {
  if (t.senderFeedback) return;
  const tekst = renFeedback(t.feedbackTekst);
  if (!tekst) {
    t.besked = { tekst: 'Skriv din feedback først.', type: 'fejl' };
    tegn();
    return;
  }
  // Gemmes på telefonen først, så intet går tabt, hvis nettet forsvinder midt i.
  try {
    feedbackKoe.tilfoej(tekst);
  } catch {
    t.besked = { tekst: 'Telefonen kunne ikke gemme din feedback. Frigør plads, og prøv igen.', type: 'fejl' };
    tegn();
    return;
  }
  t.feedbackTekst = '';
  t.senderFeedback = true;
  tegn();
  let udfald;
  try {
    udfald = await feedbackKoe.sendVentende();
  } finally {
    t.senderFeedback = false;
  }
  t.besked = FEEDBACK_SVAR[udfald] ?? FEEDBACK_SVAR.fejl;
  t.visning = 'start';
  tegn();
}

function skaermFeedback() {
  const felt = h('textarea', {
    id: 'feedbacktekst',
    klasse: 'feedback-felt',
    maxlength: String(MAKS_TEGN),
    rows: '7',
    autocapitalize: 'sentences',
    placeholder: 'Fx hvad der virker godt, hvad der var svært, eller en idé',
  });
  felt.value = t.feedbackTekst;
  const taeller = h('p', { klasse: 'feedback-taeller', 'aria-hidden': 'true' }, `${felt.value.length} / ${MAKS_TEGN}`);
  felt.addEventListener('input', () => {
    t.feedbackTekst = felt.value;
    taeller.textContent = `${felt.value.length} / ${MAKS_TEGN}`;
  });
  return [
    topMedTilbage(tilForsiden),
    h('h1', { klasse: 'titel' }, 'Giv feedback'),
    h('p', { klasse: 'intro' }, 'Fortæl, hvad der virker, og hvad der kan blive bedre.'),
    h('div', { klasse: 'info feedback-info' }, ikon('person'), h('span', {}, 'Din feedback sendes som mail fra din egen Outlook til Rasmus Winther. Han kan se dit navn og svare dig, så den er ikke anonym.')),
    h('div', { klasse: 'felt feedback-felt-boks' }, h('label', { for: 'feedbacktekst', klasse: 'felt-titel' }, 'Din feedback'), felt, taeller),
    beskedElement(),
    h('button', { type: 'button', klasse: 'feedback-send', vedTryk: sendFeedbackNu, disabled: t.senderFeedback }, ikon('send'), t.senderFeedback ? 'Sender …' : 'Send'),
  ];
}

function aabnInformation() {
  t.besked = null;
  t.visning = 'information';
  tegn();
}

async function sendTilMig(id) {
  t.igang.add(id);
  t.besked = null;
  await opdater().catch(() => {});
  try {
    await forloeb.sendTilMig(id);
  } finally {
    t.igang.delete(id);
  }
  const note = forloeb.medUgemt(await lager.hentNote(id));
  if (note?.status === STATUS.SENDT) {
    t.visning = 'start';
    t.aabenNote = null;
    t.besked = { tekst: `Referatet er sendt til ${login.brugerMail()}.`, type: 'ok' };
  }
  await opdater();
  if (document.visibilityState === 'hidden') giVedAfsendelse(note);
}

/** Sender en sendt notes referat igen fra telefonen. */
async function sendIgen(id) {
  t.igang.add(id);
  t.besked = null;
  await opdater().catch(() => {});
  const foer = (await lager.hentNote(id))?.sendtIgen;
  try {
    await forloeb.sendIgen(id);
  } finally {
    t.igang.delete(id);
  }
  const note = await lager.hentNote(id);
  if (note?.sendtIgen && note.sendtIgen !== foer) {
    t.besked = { tekst: `Referatet er sendt igen til ${login.brugerMail()}.`, type: 'ok' };
  }
  await opdater();
}

function tilForsiden() {
  t.trinTegnet.delete(t.fremdriftNote);
  t.visning = 'start';
  t.fremdriftNote = null;
  t.besked = null;
  tegn();
}

function aabnTidligere() {
  t.besked = null;
  t.visning = 'tidligere';
  opdater();
}

async function bekraeftSendt(id) {
  await forloeb.bekraeftSendt(id);
  t.visning = 'start';
  t.aabenNote = null;
  t.besked = null;
  await opdater();
}

/** Sletter med det samme, men kan fortrydes i FORTRYD_MS. Stopper en afsendelse, der er i gang. */
async function sletOptagelse(id) {
  const note = t.noter.find((n) => n.id === id);
  const tekst = note?.status === STATUS.SENDT ? 'Optagelsen er slettet.' : 'Optagelsen er slettet og bliver aldrig sendt.';
  // En tidligere sletning, der stadig kunne fortrydes, bliver endelig nu.
  if (t.fortryd) {
    clearTimeout(t.fortryd.timer);
    forloeb.endeligSlet(t.fortryd.id).catch(() => {});
  }
  await forloeb.slet(id);
  t.besked = null;
  t.fortryd = { id, tekst, timer: setTimeout(() => sletEndeligt(id), FORTRYD_MS) };
  visFortrydBjaelke();
  await opdater();
}

async function sletEndeligt(id) {
  if (t.fortryd?.id === id) {
    t.fortryd = null;
    fjernFortrydBjaelke();
  }
  await forloeb.endeligSlet(id).catch(() => {});
  await opdater();
}

async function fortrydSletning() {
  if (!t.fortryd) return;
  const { id, timer } = t.fortryd;
  clearTimeout(timer);
  t.fortryd = null;
  fjernFortrydBjaelke();
  await forloeb.fortrydSlet(id);
  await opdater();
}

// Ligger uden for #app, så den ikke laves om (og glider ind igen), hver gang skærmen tegnes.
let bjaelke = null;

function visFortrydBjaelke() {
  bjaelke?.remove();
  bjaelke = h('div', { klasse: 'toast', role: 'status' }, h('span', {}, t.fortryd.tekst), h('button', { type: 'button', vedTryk: fortrydSletning }, 'Fortryd'));
  document.body.append(bjaelke);
}

/** Bjælken glider ud samme vej, som den kom ind. Med reduceret bevægelse forsvinder den straks. */
function fjernFortrydBjaelke() {
  const gammel = bjaelke;
  bjaelke = null;
  if (!gammel) return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    gammel.remove();
    return;
  }
  gammel.classList.add('ud');
  setTimeout(() => gammel.remove(), 180);
}

function aabnTekst(id) {
  t.besked = null;
  t.fraVisning = t.visning === 'tidligere' ? 'tidligere' : 'start';
  t.visning = 'tekst';
  t.aabenNote = id;
  opdater();
}

function tilbage() {
  t.visning = t.visning === 'tekst' ? t.fraVisning : 'start';
  t.aabenNote = null;
  t.besked = null;
  tegn();
}

// Optagelsens afslutning

const AFSLUT_BESKEDER = {
  afbrudt: 'afbrudt',
  plads: 'pladsMangler',
  pladsTom: 'pladsTom',
  lagerTom: 'lagerTom',
  maks: 'maksNaaet',
  maksKort: 'maksNaaetKort',
  tom: 'tomOptagelse',
};

optager.naarAfsluttet(({ id, grund }) => {
  clearInterval(urTimer);
  kurve.stop();
  sidsteStroem = null;
  if (grund === 'afbrudt') {
    sidstAfbrudt = { id, tid: Date.now() };
    if (document.visibilityState === 'hidden') advarStoppet(id);
  } else {
    sidstAfbrudt = null;
  }
  t.visning = 'start';
  if (AFSLUT_BESKEDER[grund]) visFejl(AFSLUT_BESKEDER[grund]);
  if (grund === 'tom' || grund === 'pladsTom' || grund === 'lagerTom') {
    opdater();
    return;
  }
  // Lyden er gemt. Nu får optagelsen et navn, før den sendes.
  t.visning = 'navn';
  t.navnNote = id;
  t.navnUdkast = null;
  opdater();
});

// "Stopper om 5 minutter" eller "har kørt i 2 timer". Den seneste står på optageskærmen.
optager.naarAdvaret((type) => {
  t.advarsel = besked(type, 'snartSlut');
  tegn();
});

/** Hvor mange minutters optagelse (128 kbit/s) der er plads til, eller null, når det ikke kan ses. */
async function pladsIMinutter() {
  try {
    const { quota, usage } = await navigator.storage.estimate();
    if (!Number.isFinite(quota) || !Number.isFinite(usage)) return null;
    return Math.floor(Math.max(0, quota - usage) / 960000);
  } catch {
    return null;
  }
}

/**
 * Under ca. 2 timers plads får brugeren en venlig besked på optageskærmen. Optagelsen kører uanset.
 * Den går forud for beskeden om skærmen, som kan nå at komme først.
 */
async function advarOmPlads() {
  const minutter = await pladsIMinutter();
  if (minutter !== null && minutter < 125 && optager.erAktiv() && (!t.advarsel || t.advarsel === BESKEDER.skaerm)) {
    t.advarsel = lidtPlads(minutter);
    tegn();
  }
}

function opdaterUr() {
  const ur = document.getElementById('ur');
  if (ur) ur.textContent = formaterTid(Date.now() - t.startTid);
}

// Byggeklodser

/** Toppen på skærme, man kan gå tilbage fra. Samme sted og udseende overalt. */
function topMedTilbage(vedTryk) {
  return h(
    'header',
    { klasse: 'top' },
    h('button', { type: 'button', klasse: 'top-knap tilbage-knap', vedTryk }, ikon('tilbage'), 'Tilbage'),
    ordmaerke(),
  );
}

/**
 * Overskrift med en optagelses navn. Et langt navn får mindre skrift. Med klem fylder det højst tre linjer,
 * så resten af skærmen kan ses; hele navnet står stadig i elementet og i title.
 */
function noteTitel(tekst, { klem = false } = {}) {
  const lang = [...tekst].length > 40;
  return h('h1', { klasse: `titel note${lang ? ' lang' : ''}${lang && klem ? ' klemt' : ''}`, title: lang && klem ? tekst : undefined }, tekst);
}

function ordmaerke() {
  // I mørk tilstand en udgave med lyse bogstaver. Ø'et er blåt i begge.
  return h(
    'picture',
    {},
    h('source', { srcset: 'ordmaerke-lys.svg', media: '(prefers-color-scheme: dark)' }),
    h('img', { klasse: 'ordmaerke', src: 'ordmaerke.svg', alt: 'ØLLGAARD', width: '145', height: '28' }),
  );
}

// Beskeden, der sidst stod på skærmen. Samme besked glider ikke ind igen, når skærmen tegnes på ny.
let sidsteBesked = null;
let tegnetBesked = null;

function beskedElement() {
  if (!t.besked) return null;
  const fejl = t.besked.type === 'fejl';
  tegnetBesked = t.besked.tekst;
  return h(
    'p',
    { klasse: `besked ${t.besked.type}${t.besked.tekst === sidsteBesked ? '' : ' ny'}`, role: fejl ? 'alert' : 'status' },
    ikon(fejl ? 'advarsel' : 'tjek'),
    h('span', {}, t.besked.tekst),
  );
}

/**
 * Lader en animation, der kører i ring, fortsætte i samme takt, selv om elementet er nyt. Skærmen tegnes forfra
 * ved hver ændring, og uden dette ville spinnere og den røde prik starte forfra hver gang.
 */
function iTakt(el, ms) {
  el.style.setProperty('--takt', `-${Math.round(performance.now() % ms)}ms`);
  return el;
}

function spinner() {
  return iTakt(h('span', { klasse: 'spinner', 'aria-hidden': 'true' }), 800);
}

function venter(tekst) {
  return h('p', { klasse: 'venter', role: 'status' }, spinner(), tekst);
}

function knap(tekst, vedTryk, { klasse, ikonNavn } = {}) {
  return h('button', { klasse, vedTryk }, ikonNavn ? ikon(ikonNavn) : null, tekst);
}

function startNavn() {
  const felt = h('input', {
    id: 'startnavn',
    klasse: 'navnefelt',
    type: 'text',
    maxlength: '120',
    enterkeyhint: 'done',
    autocomplete: 'off',
    autocapitalize: 'sentences',
    placeholder: 'Fx Møde omkring SAS Lounge',
  });
  felt.value = t.valgtNavn;
  felt.addEventListener('input', () => { t.valgtNavn = felt.value; });
  // Enter lukker tastaturet. Optagelsen startes kun med Optag.
  felt.addEventListener('keydown', (e) => { if (e.key === 'Enter') felt.blur(); });
  return h('div', { klasse: 'felt start-navn' }, h('label', { for: 'startnavn', klasse: 'felt-titel' }, 'Navn (valgfrit)'), felt);
}

function kortHoved(note, ikonNavn, ikonKlasse, forklaring) {
  return h(
    'div',
    { klasse: 'kort-hoved' },
    h('span', { klasse: `status-ikon ${ikonKlasse}` }, ikonNavn === 'spinner' ? spinner() : ikon(ikonNavn)),
    h(
      'div',
      {},
      h('p', { klasse: 'dato' }, note.titel || formaterDato(note.oprettet)),
      note.titel ? h('p', { klasse: 'tid' }, formaterDato(note.oprettet)) : null,
      h('p', { klasse: 'forklaring' }, forklaring),
    ),
  );
}

/** Handlinger øverst, derefter Læs og Slet ved siden af hinanden. Slet findes på alle kort. */
function kortKnapper(note, handlinger, laes) {
  return h(
    'div',
    { klasse: 'knapper' },
    ...handlinger,
    h(
      'div',
      { klasse: 'knap-raekke' },
      laes ? knap('Læs', () => aabnTekst(note.id), { klasse: 'hvid', ikonNavn: 'tekst' }) : null,
      knap('Slet', () => sletOptagelse(note.id), { klasse: 'slet', ikonNavn: 'slet' }),
    ),
  );
}

/** Forklaring og knapper for en note, der ikke er sendt. Bruges i Afventer og Tidligere optagelser. */
function kortIndhold(note) {
  if (t.igang.has(note.id) || note.status === STATUS.SENDER || note.status === STATUS.SENDER_MAIL) {
    return { klasse: 'kort', ikonNavn: 'spinner', ikonKlasse: 'venter', forklaring: 'Laver referat …', handlinger: [], laes: false };
  }

  if (note.status === STATUS.TEKST_KLAR) {
    if (note.maaskeSendt) {
      return {
        klasse: 'kort fejl', ikonNavn: 'advarsel', ikonKlasse: 'fejl', forklaring: BESKEDER.maaskeSendt,
        handlinger: [knap('Læs og send', () => aabnTekst(note.id))], laes: false,
      };
    }
    const forklaring = note.fejlType ? mailFejlTekst(note) : 'Referatet er klar.';
    const send = note.fejlType === 'login'
      ? knap('Log ind og prøv igen', () => logInd({ id: note.id, handling: 'send' }), { ikonNavn: 'person' })
      : knap('Send igen', () => behandlOgSend(note.id), { ikonNavn: 'send' });
    return {
      klasse: note.fejlType ? 'kort fejl' : 'kort',
      ikonNavn: note.fejlType ? 'advarsel' : 'tekst',
      ikonKlasse: note.fejlType ? 'fejl' : '',
      forklaring,
      handlinger: [send],
      laes: true,
    };
  }

  const proevIgen = note.fejlType === 'login'
    ? knap('Log ind og prøv igen', () => logInd({ id: note.id, handling: 'behandl' }), { ikonNavn: 'person' })
    : knap('Prøv igen', () => behandlOgSend(note.id), { ikonNavn: 'igen' });

  if (note.status === STATUS.GEMT || note.status === STATUS.OPTAGER) {
    const send = note.navngivet ? proevIgen : knap('Navngiv og send', () => aabnNavn(note.id), { ikonNavn: 'send' });
    const kanFortsaette = note.status === STATUS.GEMT && note.afbrudt;
    return {
      klasse: 'kort', ikonNavn: 'ur', ikonKlasse: 'venter',
      forklaring: note.afbrudt ? BESKEDER.afbrudt : note.kilde === 'fil' ? 'Lydfilen er gemt.' : 'Optagelsen er gemt.',
      handlinger: kanFortsaette ? [fortsaetKnap(note.id), send] : [send],
      laes: false,
    };
  }

  return {
    klasse: 'kort fejl', ikonNavn: 'advarsel', ikonKlasse: 'fejl',
    forklaring: besked(note.fejlType),
    handlinger: [proevIgen],
    laes: false,
  };
}

function kort(note) {
  const k = kortIndhold(note);
  return h('section', { klasse: k.klasse }, kortHoved(note, k.ikonNavn, k.ikonKlasse, k.forklaring), kortKnapper(note, k.handlinger, k.laes));
}

function klokken(ms) {
  return new Date(ms).toLocaleTimeString('da-DK', { hour: '2-digit', minute: '2-digit' }).replace(':', '.');
}

function formaterVarighed(ms) {
  if (!Number.isFinite(ms)) return null;
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} sek`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  return min % 60 ? `${Math.floor(min / 60)} t ${min % 60} min` : `${min / 60} t`;
}

/** Sendt, Venter eller Fejlet. Ikon og tekst, så status ikke kun vises med farve. */
function statusFor(note) {
  if (note.status === STATUS.SENDT) return { tekst: 'Sendt', klasse: 'ok', ikonNavn: 'tjek' };
  if (note.status === STATUS.FEJL || note.fejlType) return { tekst: 'Fejlet', klasse: 'fejl', ikonNavn: 'advarsel' };
  return { tekst: 'Venter', klasse: 'venter', ikonNavn: 'ur' };
}

function sletteTekst(note) {
  const dage = slettesOm(note, Date.now());
  if (dage === null) return 'Slettes ikke, før den er sendt';
  if (dage === 0) return 'Slettes i dag';
  return dage === 1 ? 'Slettes om 1 dag' : `Slettes om ${dage} dage`;
}

function sendtKnapper(note) {
  const send = t.igang.has(note.id) ? venter('Sender mail …')
    : note.fejlType === 'login'
      ? knap('Log ind og prøv igen', () => logInd({ id: note.id, handling: 'sendIgen' }), { ikonNavn: 'person' })
      : knap('Send referat igen', () => sendIgen(note.id), { ikonNavn: 'send' });
  return kortKnapper(note, [send], true);
}

function historikKort(note) {
  const status = statusFor(note);
  const sendt = note.status === STATUS.SENDT;
  const indhold = sendt ? null : kortIndhold(note);
  const advarsel = sendt
    ? (note.maaskeSendt || note.fejlType ? mailFejlTekst(note) : null)
    : indhold.forklaring;
  // Typen, AI'en valgte. Før afsendelsen er der ingen.
  const type = typeNavn(note.type);
  return h(
    'section',
    { klasse: `kort historik${status.klasse === 'fejl' ? ' fejl' : ''}` },
    h(
      'div',
      { klasse: 'historik-top' },
      h('p', { klasse: 'dato' }, note.titel || formaterDato(note.oprettet)),
      h('span', { klasse: `status-maerke ${status.klasse}` }, ikon(status.ikonNavn), status.tekst),
    ),
    h('p', { klasse: 'meta' }, [type, formaterDato(note.oprettet), formaterVarighed(note.varighedMs)].filter(Boolean).join(' · ')),
    h('p', { klasse: 'slettes' }, sletteTekst(note)),
    note.sendtIgen ? h('p', { klasse: 'meta' }, `Sendt igen kl. ${klokken(note.sendtIgen)}`) : null,
    advarsel ? h('p', { klasse: 'forklaring' }, advarsel) : null,
    sendt ? sendtKnapper(note) : kortKnapper(note, indhold.handlinger, indhold.laes),
  );
}

function hjaelpTilHjemmeskaerm() {
  const installeret = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (installeret) return null;
  return h(
    'aside',
    { klasse: 'hjaelp' },
    ikon('del'),
    h(
      'div',
      {},
      h('p', {}, 'Læg appen på hjemmeskærmen, så dine optagelser ikke bliver slettet af browseren.'),
      h('p', {}, 'iPhone: Del, derefter Føj til hjemmeskærm. Android: Menu, derefter Føj til startskærm.'),
    ),
  );
}

// Skærme

function skaermLogin() {
  return [
    h(
      'div',
      { klasse: 'login' },
      h(
        'div',
        { klasse: 'login-midte' },
        ordmaerke(),
        h('h1', { klasse: 'app-navn' }, APP_NAVN),
        h('p', { klasse: 'undertitel' }, 'Indtal noter, møder og påmindelser. Du får et referat på din egen mail.'),
        beskedElement(),
      ),
      h(
        'div',
        { klasse: 'noegle' },
        knap('Log ind', () => logInd(), { ikonNavn: 'person' }),
        h('p', { klasse: 'lille' }, 'Med din ØLLGAARD-konto'),
        hjaelpTilHjemmeskaerm(),
      ),
    ),
  ];
}

function loginKnap() {
  return knap('Log ind med din ØLLGAARD-konto', () => logInd(), { ikonNavn: 'person' });
}

function loginBoks() {
  if (t.loginStatus !== 'nej') return null;
  return h(
    'section',
    { klasse: 'login-boks', 'aria-label': 'Login' },
    h('p', {}, 'Du er ikke logget ind. Du kan stadig optage. Log ind for at få dine referater sendt.'),
    loginKnap(),
  );
}

/**
 * Fast bundlinje på forsiden, inden for tommelfingerens rækkevidde: Tidligere, Optag og Upload lydfil.
 * Optag er stadig det vigtigste og står i midten.
 */
function bundlinje() {
  const spaerret = t.starter || t.fornyer || t.gemmerFil;
  return h(
    'div',
    { klasse: 'bund' },
    // Teksten står i sit eget felt, så den kan skjules på en meget smal skærm. Knappernes navn er det samme.
    h('button', { type: 'button', klasse: 'bund-knap', 'aria-label': 'Tidligere optagelser', vedTryk: aabnTidligere }, ikon('liste'), h('span', { klasse: 'bund-tekst' }, 'Tidligere')),
    h('button', { klasse: 'optag', vedTryk: optag, disabled: spaerret }, ikon('mikrofon'), 'Optag'),
    h('button', { type: 'button', klasse: 'bund-knap', 'aria-label': 'Upload lydfil', vedTryk: vaelgFil, disabled: spaerret }, ikon('upload'), h('span', { klasse: 'bund-tekst' }, 'Upload lydfil')),
  );
}

/** Det, appen er i gang med, står lige over bundlinjen. */
function bundStatus() {
  const tekst = t.fornyer ? 'Logger ind …' : t.gemmerFil ? 'Gemmer lydfilen …' : null;
  return tekst ? h('div', { klasse: 'bund-status' }, venter(tekst)) : null;
}

function skaermStart() {
  // Sendte noter venter ikke på noget. De ligger under Tidligere optagelser.
  const afventer = t.noter.filter((n) => n.id !== optager.aktivId() && n.status !== STATUS.SENDT);
  return [
    h(
      'header',
      { klasse: 'top' },
      ordmaerke(),
      h('button', { klasse: 'top-knap', vedTryk: aabnInformation }, ikon('info'), 'Information'),
    ),
    h('h1', { klasse: 'titel app-navn' }, APP_NAVN),
    beskedElement(),
    // Er man ikke logget ind, står det i stedet for introen.
    loginBoks() ?? h('p', { klasse: 'intro' }, 'Indtal noter, møder og påmindelser. Du får referatet i Word på mail.'),
    startNavn(),
    afventer.length ? h('h2', { klasse: 'sektion-titel' }, 'Afventer') : null,
    afventer.length
      ? h('div', { klasse: 'liste' }, ...afventer.map(kort))
      // Intet venter: en kort forklaring til den, der åbner appen første gang.
      : h('p', { klasse: 'kom-i-gang' }, ikon('mikrofon'), h('span', {}, 'Tryk Optag, og tal. Tryk Stop, når du er færdig. Så laver appen referatet.')),
    hjaelpTilHjemmeskaerm(),
    h('button', { type: 'button', klasse: 'feedback-knap langt-moede-knap', vedTryk: aabnLangeMoeder }, ikon('info'), 'Langt møde? Sådan gør du'),
    feedbackKnap(),
    // Plads, så det nederste indhold kan rulles fri af bundlinjen.
    h('div', { klasse: 'bund-plads', 'aria-hidden': 'true' }),
    bundStatus(),
    bundlinje(),
  ];
}

// Skærmen efter Send: fire trin, der krydses af undervejs

/** Teksten, når et afsnit ikke kunne transskriberes, med tidsrum. null, når intet mangler. */
function hulBesked(note) {
  if (Array.isArray(note.mangler) && note.mangler.length) {
    // Bindestregen knækker ikke, så et tidsrum aldrig deles over to linjer.
    const rum = note.mangler.map((r) => String(r).replace(/-/g, '‑'));
    return `Dette afsnit kunne ikke transskriberes: ${rum.join(', ')}. Det står i referatet og i bilaget.`;
  }
  return note.huller ? 'Et stykke af optagelsen kunne ikke transskriberes. Se bilaget i Word-dokumentet.' : null;
}

/** En advarsel i den røde fejlstil med ikon. */
function advarselLinje(tekst, egenskaber = {}) {
  return h('p', { klasse: 'besked fejl', ...egenskaber }, ikon('advarsel'), h('span', {}, tekst));
}

function trinPunkt(tilstand, titel, tekst, egenskaber = {}, ekstra = null) {
  const tegnet = tilstand === 'faerdig' ? ikon('tjek')
    : tilstand === 'fejl' ? ikon('advarsel')
      : tilstand === 'igang' ? spinner() : null;
  return h(
    'li',
    { ...egenskaber, klasse: `trin-punkt ${tilstand}` },
    h('span', { klasse: 'trin-ikon', 'aria-hidden': 'true' }, tegnet),
    h('div', {}, h('p', { klasse: 'trin-titel' }, titel), tekst ? h('p', { klasse: 'trin-tekst' }, tekst) : null, ekstra),
  );
}

/**
 * Anslået ventetid for noten, som tekst ("Ca. 1 minut tilbage"), eller null, når den ikke kan anslås
 * (ukendt længde, eller afsendelsen blev ikke startet her).
 */
function ventetid(note) {
  const startet = t.startet.get(note.id);
  const ialt = anslaaetSek({ varighedMs: note.varighedMs, bytes: note.bytes });
  if (!startet || ialt === null) return null;
  let rest = ialt - (Date.now() - startet) / 1000;
  // Mailen sendes på få sekunder.
  if (fase(note) === 3) rest = Math.min(rest, 20);
  return tilbageTekst(rest);
}

/** Ventetiden rettes hvert 5. s uden at tegne skærmen om, så spinnerne ikke starter forfra. */
let ventetidUr = null;
function holdVentetidOpdateret() {
  const felt = document.getElementById('tilbage');
  if (!felt) {
    clearInterval(ventetidUr);
    ventetidUr = null;
    return;
  }
  ventetidUr ??= setInterval(() => {
    const el = document.getElementById('tilbage');
    const note = t.noter.find((n) => n.id === t.fremdriftNote);
    const tekst = note && ventetid(note);
    if (el && tekst) el.textContent = tekst;
  }, 5000);
}

/** Hvor langt noten er: 1 sender lyden, 2 laver referatet, 3 sender mailen, 4 færdig. */
function fase(note) {
  if (note.status === STATUS.SENDT) return 4;
  if (note.status === STATUS.SENDER_MAIL || note.status === STATUS.TEKST_KLAR) return 3;
  return note.fremdrift === 'laver' ? 2 : 1;
}

/** Hvilket trin der fejlede, og hvad der skal stå. null, når intet fejlede. */
function fremdriftFejl(note) {
  if (t.igang.has(note.id)) return null;
  if (note.status === STATUS.FEJL) {
    if (note.fremdrift === 'laver' || note.fejlType === 'ingenTale') {
      return { trin: 3, titel: 'Referatet kunne ikke laves lige nu', tekst: besked(note.fejlType) };
    }
    return { trin: 2, titel: 'Lyden kunne ikke sendes', tekst: besked(note.fejlType) };
  }
  if (note.status === STATUS.TEKST_KLAR && (note.fejlType || note.maaskeSendt)) {
    return { trin: 4, titel: 'Mailen blev ikke sendt', tekst: mailFejlTekst(note) };
  }
  return null;
}

function skaermFremdrift() {
  const note = t.noter.find((n) => n.id === t.fremdriftNote);
  if (!note) {
    t.visning = 'start';
    return skaermStart();
  }
  const mail = login.brugerMail();
  const p = fase(note);
  const fejl = fremdriftFejl(note);
  const trin = [
    trinPunkt('faerdig', note.kilde === 'fil' ? 'Lydfilen er gemt' : 'Optagelsen er gemt', 'På telefonen'),
    fejl?.trin === 2 ? trinPunkt('fejl', fejl.titel, fejl.tekst)
      : p > 1 ? trinPunkt('faerdig', 'Lyden er sendt') : uploadTrin(note.id),
    fejl?.trin === 3 ? trinPunkt('fejl', fejl.titel, fejl.tekst)
      : p > 2 ? trinPunkt('faerdig', 'Referatet er lavet', null, {}, hulBesked(note) ? advarselLinje(hulBesked(note), { klasse: 'besked fejl trin-hul' }) : null)
        : p === 2 && !fejl ? trinPunkt('igang', 'Referatet laves …', 'Det kan tage et par minutter.')
          : trinPunkt('venter', 'Referatet laves'),
    fejl?.trin === 4 ? trinPunkt('fejl', fejl.titel, fejl.tekst)
      : p === 4 ? trinPunkt('faerdig', `Referatet er sendt til ${mail}`)
        : trinPunkt(p === 3 && !fejl ? 'igang' : 'venter', 'Referatet sendes til din mail'),
  ];
  // Fluebenet tegnes, første gang et trin vises som færdigt. Ikke igen, når skærmen tegnes på ny.
  const vist = t.trinTegnet.get(note.id) ?? new Set();
  const faerdige = new Set();
  trin.forEach((punkt, nr) => {
    if (!punkt.classList.contains('faerdig')) return;
    faerdige.add(nr);
    if (!vist.has(nr)) punkt.classList.add('ny');
  });
  t.trinTegnet.set(note.id, faerdige);
  const type = typeNavn(note.type);
  const meta = [type, formaterVarighed(note.varighedMs)].filter(Boolean).join(' · ');
  let nederst;
  if (fejl) {
    // Kunne Google ikke bruge lyden, kan Prøv igen lykkes (lyden prøves i småbidder). Kun for lange filer giver det intet.
    const kanIgen = !['ingenTale', 'forLang', 'forLangFormat', 'forLangUdelt'].includes(note.fejlType) && !note.maaskeSendt;
    const igen = note.fejlType === 'login'
      ? knap('Log ind og prøv igen', () => logInd({ id: note.id, handling: note.status === STATUS.TEKST_KLAR ? 'send' : 'behandl' }), { ikonNavn: 'person' })
      : knap('Prøv igen', () => behandlOgSend(note.id), { ikonNavn: 'igen' });
    nederst = h('div', { klasse: 'knapper' }, kanIgen ? igen : null, knap('Til forsiden', tilForsiden, { klasse: 'hvid', ikonNavn: 'tilbage' }));
  } else if (p === 4) {
    nederst = [
      h('p', { klasse: 'mail-linje' }, 'Du finder det også under ', h('strong', {}, 'Tidligere'), ' i 7 dage.'),
      knap('Ny optagelse', tilForsiden, { ikonNavn: 'mikrofon' }),
    ];
  } else {
    const tid = t.igang.has(note.id) ? ventetid(note) : null;
    nederst = [
      h('p', { klasse: 'mail-linje' }, 'Sendes til ', h('strong', {}, mail)),
      tid
        // Tiden står først og fremhævet. Den rettes hvert 5. s (holdVentetidOpdateret) og læses ikke op hver gang.
        ? h('div', { klasse: 'info ventetid' }, ikon('ur'), h('span', {}, h('strong', { id: 'tilbage', 'aria-live': 'off' }, tid), ' – lad appen være åben. Skærmen holdes tændt imens. Lukker du den, får du en besked og kan sende igen bagefter.'))
        : h('div', { klasse: 'info' }, ikon('info'), h('span', {}, 'Hold appen åben, til referatet er sendt. Lukker du den, får du en besked og kan sende igen bagefter.')),
      // En ny optagelse kan startes, mens referatet laves. Appen er stadig åben.
      knap('Ny optagelse', tilForsiden, { klasse: 'hvid', ikonNavn: 'mikrofon' }),
    ];
  }
  return [
    h('header', { klasse: 'top' }, ordmaerke()),
    // Trinnene er det vigtige her. Hele navnet står under Tidligere og i mailen.
    noteTitel(note.titel || 'Optagelse', { klem: true }),
    meta ? h('p', { klasse: 'undertitel' }, meta) : null,
    // Fejl som manglende net ved login vises her. At referatet er sendt, står allerede i trinene.
    t.besked?.type === 'fejl' ? beskedElement() : null,
    h('div', { klasse: 'trin-kort' }, h('ol', { klasse: 'trin-liste', 'aria-live': 'polite' }, ...trin)),
    // Nederst på skærmen, inden for tommelfingeren.
    h('div', { klasse: 'trin-bund' }, ...[nederst].flat()),
  ];
}

/** Telefonens platform ud fra browseren. iPad med skrivebordsadresse regnes som iPhone. */
function platform() {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios';
  if (/Android/.test(ua)) return 'android';
  return 'andet';
}

/** Et af telefonens egne knapnavne, vist som en lille grå knap, så det er nemt at genkende. */
function tlfKnap(ikonEl, tekst, skjultTekst) {
  return h('span', { klasse: tekst ? 'tlf' : 'tlf kun-ikon' }, ikonEl, tekst || h('span', { klasse: 'skjult' }, skjultTekst));
}

/**
 * Sådan kommer en optagelse fra telefonens egen optager ind i appen. Knapnavnene er som på en dansk telefon
 * (Apples vejledning: Memoer → ⋯ → Del → Gem i Arkiver). Kun afsnittet for ens egen telefon vises.
 */
/** Nummererede trin på et kort. Hvert punkt er en liste af tekst og telefonens knapnavne. */
const trin = (...punkter) => h('ol', { klasse: 'guide' }, ...punkter.map((indhold) => h('li', {}, h('span', {}, ...indhold))));

function lydfilVejledninger(afsnit) {
  const p = platform();
  const iphone = afsnit(
    'Lydfil fra Memoer',
    trin(
      ['Åbn ', tlfKnap(ikon('boelge'), 'Memoer'), ', og tryk på optagelsen.'],
      ['Tryk på ', tlfKnap(ikon('mere'), null, 'Mere'), ' og derefter på ', tlfKnap(ikon('del'), 'Del'), '.'],
      ['Rul ned, og tryk på ', tlfKnap(ikon('mappe'), 'Gem i Arkiver'), '. Vælg fx På min iPhone, og tryk Gem.'],
      ['Tryk på Upload lydfil herunder, og vælg optagelsen.'],
    ),
    knap('Upload lydfil', vaelgFil, { klasse: 'hvid', ikonNavn: 'upload' }),
    h('p', { klasse: 'guide-note' }, 'Optagelsen gemmes som m4a. Vælg ikke "Kan redigeres" under Indstillinger.'),
  );
  const android = afsnit(
    'Lydfil fra telefonens optager',
    trin(
      ['Åbn Stemmeoptager (Samsung) eller Optager (Pixel), og hold fingeren på optagelsen.'],
      ['Tryk på ', tlfKnap(ikon('delAndroid'), 'Del'), '. Spørger telefonen, så vælg lyd, ikke tekst.'],
      ['Vælg ', tlfKnap(h('img', { src: 'maerke.svg', alt: '' }), 'Transskribering'), '.'],
      ['Appen åbner med lydfilen klar. Giv den et navn, og tryk Send.'],
    ),
    h('p', { klasse: 'guide-note' }, 'Appen står kun i Del-menuen, når den er føjet til startskærmen.'),
  );
  if (p === 'ios') return [iphone];
  if (p === 'android') return [android];
  return [iphone, android];
}

/** Sådan lægges appen på hjemmeskærmen. Knapnavnene er som i Safari og Chrome på en dansk telefon. */
function hjemmeskaermVejledning() {
  const installeret = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  if (installeret) return [h('p', {}, 'Du bruger allerede appen fra hjemmeskærmen.')];
  const p = platform();
  const iphone = [
    trin(
      ['Åbn appen i Safari.'],
      ['Tryk på ', tlfKnap(ikon('del'), 'Del'), ' nederst på skærmen.'],
      ['Rul ned, og tryk på ', tlfKnap(ikon('tilfoej'), 'Føj til hjemmeskærm'), '.'],
      ['Tryk Tilføj. Åbn derefter appen fra ikonet på hjemmeskærmen.'],
    ),
    h('p', { klasse: 'guide-note' }, 'Så bliver dine optagelser ikke slettet af browseren.'),
  ];
  const android = [
    trin(
      ['Åbn appen i Chrome.'],
      ['Tryk på ', tlfKnap(ikon('menu'), null, 'Menu'), ' øverst til højre.'],
      ['Tryk på ', tlfKnap(ikon('tilfoej'), 'Føj til startskærm'), '. Står der Installer app, så tryk på den.'],
      ['Tryk Installer. Åbn derefter appen fra ikonet på startskærmen.'],
    ),
    h('p', { klasse: 'guide-note' }, 'Så står appen i Del-menuen, og dine optagelser bliver ikke slettet af browseren.'),
  ];
  if (p === 'ios') return iphone;
  if (p === 'android') return android;
  return [h('h3', {}, 'iPhone'), ...iphone, h('h3', {}, 'Android'), ...android];
}

/**
 * Et afsnit, der er foldet sammen, til man trykker på overskriften. Hvad der er foldet ud, huskes,
 * så det ikke klapper sammen, når skærmen tegnes igen, eller man kommer tilbage til Information.
 */
function foldAfsnit(titel, ...indhold) {
  const el = h(
    'details',
    { klasse: 'info-fold', open: t.infoAaben.has(titel) },
    h('summary', {}, h('span', {}, titel), ikon('pil')),
    h('div', { klasse: 'fold-indhold' }, ...indhold),
  );
  el.addEventListener('toggle', () => {
    if (el.open) t.infoAaben.add(titel);
    else t.infoAaben.delete(titel);
  });
  // Kun når brugeren selv åbner afsnittet, ikke når skærmen tegnes på ny.
  el.firstChild.addEventListener('click', () => { el.lastChild.classList.toggle('ny', !el.open); });
  return el;
}

const punkter = (...linjer) => h('ul', { klasse: 'info-liste' }, ...linjer.map((l) => h('li', {}, l)));

const LANGE_MOEDER = 'Lange møder';

/** Fra forsiden: Information med afsnittet om lange møder foldet ud og rullet frem. */
function aabnLangeMoeder() {
  t.infoAaben.add(LANGE_MOEDER);
  aabnInformation();
  requestAnimationFrame(() => document.getElementById('lange-moeder')?.scrollIntoView({ block: 'start' }));
}

/**
 * Telefonens egen optager optager også med låst skærm. Det kan en webapp ikke (iPhone slår mikrofonen fra,
 * når appen ikke er fremme). Derfor er den vejen til lange møder. Kæden er for ens egen telefon.
 */
function langeMoederAfsnit() {
  const p = platform();
  const kaeder = {
    ios: 'iPhone: Memoer → ⋯ → Del → Gem i Arkiver → Upload lydfil i appen.',
    android: 'Android: Stemmeoptager eller Optager → Del → Transskribering.',
  };
  const kaede = p === 'ios' || p === 'android' ? [kaeder[p]] : [kaeder.ios, kaeder.android];
  const el = foldAfsnit(
    LANGE_MOEDER,
    punkter(
      'Sikrest over 1 time: Optag i telefonens egen optager. Den optager også med låst skærm. Send filen til appen bagefter.',
      ...kaede,
      'Eller optag i appen: Sæt telefonen til opladning, lad skærmen være tændt, og lås den ikke. Stopper optagelsen, så tryk Fortsæt optagelsen. Det bliver til ét referat.',
      ...(p === 'android' ? [] : ['iPhone: Slukker skærmen af sig selv, så sæt Autolås til Aldrig under lange møder (Indstillinger → Skærm & lysstyrke → Autolås).']),
    ),
  );
  el.id = 'lange-moeder';
  return el;
}

function godeRaad() {
  return h(
    'section',
    { klasse: 'info-afsnit' },
    h('h2', {}, 'Gode råd'),
    langeMoederAfsnit(),
    foldAfsnit('Læg appen på hjemmeskærmen', ...hjemmeskaermVejledning()),
    foldAfsnit(
      'Gode optagelser',
      punkter(
        'Læg telefonen tæt på den, der taler, med skærmen opad. Til møder: midt på bordet.',
        'Sig i starten, hvad det handler om, hvor du er, og hvem der er med.',
        'Sig navne, tal, mål og datoer tydeligt. Det, der ikke kan høres, skrives som [uklart] i stedet for at blive gættet.',
      ),
    ),
    foldAfsnit(
      'Hvis noget afbryder',
      punkter(
        'Et opkald eller en låst skærm kan stoppe optagelsen. Det optagede er gemt. Tryk Fortsæt optagelsen for at optage videre i samme optagelse.',
        'Uden net bliver optagelsen liggende på telefonen. Tryk Prøv igen, når du har net.',
        'En optagelse slettes aldrig, før referatet er sendt, eller du selv har valgt Slet.',
      ),
    ),
    foldAfsnit(
      'Tidligere optagelser',
      punkter(
        'Under Tidligere optagelser ligger dine optagelser fra de sidste 7 dage. Tryk Læs for at se referatet.',
        'Send referat igen sender det samme referat en gang til, uden at det skal laves igen.',
        `Slet kan fortrydes i ${Math.round(FORTRYD_MS / 1000)} sekunder.`,
      ),
    ),
    foldAfsnit(
      'Grænser',
      punkter(
        'En optagelse kan vare op til 4 timer. Appen advarer 5 minutter før. Ved lange møder: sæt telefonen til opladning, og lad skærmen være tændt.',
        'En lydfil må højst vare 4 timer og fylde 500 MB. Appen kan bruge m4a, mp3, wav, ogg og webm. Filer i ogg kan højst være 2½ time.',
        'Du kan vælge op til 10 lydfiler på én gang. De bliver til ét referat i den rækkefølge, du vælger.',
        'Et langt møde sendes i dele og kan tage nogle minutter. Lyden bliver den samme.',
        '3 timer fylder ca. 175 MB på telefonen, og skærmen er tændt hele tiden. Det bruger anslået en tredjedel af batteriet, så sæt telefonen til opladning.',
      ),
    ),
  );
}

/** Om notifikationer er slået til, og hjælp til at slå dem til. Telefonens egne knapnavne på dansk. */
function notifikationAfsnit() {
  const tilstand = notifikationer.tilstand();
  if (tilstand === 'til') return [h('p', {}, 'Notifikationer er slået til. Du får besked, hvis optagelsen stopper, og når referatet er sendt.')];
  if (tilstand === 'mangler') return [h('p', {}, 'Notifikationer virker kun, når appen er lagt på hjemmeskærmen.')];
  const forklaring = 'Slå dem til, så du får besked, hvis optagelsen stopper, og når referatet er sendt.';
  if (tilstand === 'spoerg') {
    return [
      h('p', {}, `Notifikationer er ikke slået til. ${forklaring}`),
      knap('Slå notifikationer til', async () => {
        await notifikationer.bedOmTilladelse();
        tegn();
      }, { klasse: 'hvid' }),
    ];
  }
  const p = platform();
  const iphone = 'iPhone: Åbn Indstillinger → Notifikationer → Transskribering, og slå Tillad notifikationer til.';
  const android = 'Android: Hold fingeren på appens ikon → Appinfo → Notifikationer, og slå dem til.';
  return [
    h('p', {}, `Notifikationer er slået fra. ${forklaring}`),
    punkter(...(p === 'ios' ? [iphone] : p === 'android' ? [android] : [iphone, android])),
  ];
}

function skaermInformation() {
  const afsnit = (titel, ...indhold) => h('section', { klasse: 'info-afsnit' }, h('h2', {}, titel), ...indhold);
  return [
    topMedTilbage(tilForsiden),
    h('h1', { klasse: 'titel' }, 'Information'),
    afsnit(
      'Hvad appen kan bruges til',
      h('p', {}, 'Indtal byggenotater, møder, påmindelser til dig selv og andet. Du får et referat på din egen mail.'),
    ),
    afsnit(
      'Sådan bruger du den',
      h(
        'ol',
        { klasse: 'trin' },
        h('li', {}, 'Skriv evt. et navn.'),
        h('li', {}, 'Tryk Optag, og tryk Stop, når du er færdig.'),
        h('li', {}, 'Giv optagelsen et navn, og tryk Send.'),
        h('li', {}, 'Du får referatet på mail som Word-dokument, som du kan rette i. Det kan tage et par minutter.'),
      ),
    ),
    ...lydfilVejledninger(afsnit),
    godeRaad(),
    afsnit(
      'Vigtigt at vide',
      h(
        'ul',
        { klasse: 'info-liste' },
        h('li', {}, 'Brug appen fra hjemmeskærmen, ikke fra en fane i Safari eller Chrome.'),
        h('li', {}, 'Svar Ja, når Microsoft spørger \'Vil du forblive logget på?\'.'),
        h('li', {}, 'Hold appen åben og skærmen tændt, mens du optager, og indtil referatet er sendt.'),
        h('li', {}, 'Lyden slettes fra telefonen, når referatet er sendt. Referatet og Word-dokumentet gemmes på telefonen i 7 dage under Tidligere. Optagelser, der ikke er sendt, gemmes, indtil de er sendt.'),
        h('li', {}, 'Referatet laves af AI. Tjek altid vigtige tal, mål og frister. Hele transskriptionen ligger bagerst i Word-dokumentet.'),
        h('li', {}, 'Lyd og tekst behandles af Google for at lave transskription og referat. De bruges ikke til at træne AI-modeller. Mailen sendes fra din egen Outlook.'),
      ),
    ),
    afsnit('Notifikationer', ...notifikationAfsnit()),
    afsnit(
      'Konto',
      ...(t.loginStatus === 'nej' || !login.harVaeretLoggetInd()
        ? [h('p', {}, 'Du er ikke logget ind.'), loginKnap()]
        : [
          h('p', { klasse: 'konto' }, 'Logget ind som ', h('strong', {}, login.brugerMail())),
          knap('Log ud', logUd, { klasse: 'hvid' }),
        ]),
    ),
    afsnit(
      'Kontakt',
      h('p', {}, 'Hvis noget ikke virker: ', h('a', { href: 'mailto:rw@ollgaard.dk' }, 'Kontakt Rasmus Winther på rw@ollgaard.dk'), '.'),
      feedbackKnap(),
    ),
  ];
}

function skaermTidligere() {
  const noter = t.noter.filter((n) => n.id !== optager.aktivId());
  return [
    topMedTilbage(tilbage),
    h('h1', { klasse: 'titel' }, 'Tidligere optagelser'),
    noter.length
      ? h('p', { klasse: 'undertitel' }, 'Her finder du dine optagelser fra de sidste 7 dage. Optagelser, der endnu ikke er sendt, gemmes, indtil de er sendt.')
      : null,
    beskedElement(),
    noter.length
      ? h('div', { klasse: 'liste historik-liste' }, ...noter.map(historikKort))
      // Intet på listen endnu: sig, hvad der kommer til at stå her, og vis vejen til forsiden.
      : h(
        'div',
        { klasse: 'tom-tilstand' },
        h('span', { klasse: 'rund', 'aria-hidden': 'true' }, ikon('liste')),
        h('h2', {}, 'Ingen optagelser endnu'),
        h('p', {}, 'Når du har sendt en optagelse, ligger referatet her i 7 dage.'),
        knap('Optag den første', tilForsiden, { ikonNavn: 'mikrofon' }),
      ),
  ];
}

function skaermOptager() {
  return [
    h(
      'div',
      { klasse: 'optager' },
      h('h1', { role: 'status' }, iTakt(h('span', { klasse: 'prik', 'aria-hidden': 'true' }), 1400), 'Optager'),
      h(
        'div',
        { klasse: 'ur-felt' },
        h('div', { klasse: 'ur', id: 'ur' }, formaterTid(Date.now() - t.startTid)),
        // Lyden som søjler. Kan lydmåleren ikke køre, vises en stille streg, og optagelsen kører som før.
        h('div', { klasse: 'kurve-plads' }, kurve.erAktiv() ? h('canvas', { klasse: 'kurve', 'aria-hidden': 'true' }) : h('div', { klasse: 'kurve rolig', 'aria-hidden': 'true' })),
        t.advarsel ? h('p', { klasse: 'advarsel', role: 'alert' }, t.advarsel) : null,
        h('p', {}, 'Lad skærmen være tændt, og læg telefonen med skærmen opad.'),
      ),
      // Samme sted og samme størrelse som Optag på forsiden.
      h('div', { klasse: 'bund nat' }, h('button', { klasse: 'stop', vedTryk: stop }, h('span', { klasse: 'firkant', 'aria-hidden': 'true' }), 'Stop')),
    ),
  ];
}

/** Referatet, som det står i mailen. Noter fra før referaterne viser den rå tekst. */
function referatVisning(note) {
  const r = note.referat;
  if (!r) return h('div', { klasse: 'tekst' }, note.tekst);
  if (r.kort) return h('div', { klasse: 'tekst' }, r.renTekst);
  return h(
    'div',
    { klasse: 'tekst' },
    r.opsummering ? h('p', {}, r.opsummering) : null,
    r.hovedpunkter?.length ? h('ul', {}, ...r.hovedpunkter.map((p) => h('li', {}, p))) : null,
  );
}

function skaermNavn() {
  const note = t.noter.find((n) => n.id === t.navnNote);
  if (!note) {
    t.visning = 'start';
    return skaermStart();
  }
  const felt = h('input', {
    id: 'titel',
    klasse: 'navnefelt',
    type: 'text',
    maxlength: '120',
    enterkeyhint: 'send',
    autocomplete: 'off',
    autocapitalize: 'sentences',
    placeholder: 'Fx Møde omkring SAS Lounge',
  });
  felt.value = t.navnUdkast ?? note.titel ?? '';
  felt.addEventListener('input', () => { t.navnUdkast = felt.value; });
  const erFil = note.kilde === 'fil' || note.kilde === 'filer';
  const filKortene = note.kilde === 'filer'
    ? (note.filer ?? []).map((fil) => filKort({ filnavn: fil.navn, varighedMs: fil.varighedMs, bytes: fil.bytes }))
    : [filKort(note)];
  const form = h(
    'form',
    { klasse: 'navn' },
    ...(erFil ? filKortene : []),
    // En lydfil kan ikke fortsættes som en optagelse.
    !erFil && note.status === STATUS.GEMT && note.afbrudt ? fortsaetKnap(note.id) : null,
    h('label', { for: 'titel', klasse: 'navn-titel' }, 'Hvad handler optagelsen om?'),
    felt,
    h('p', { klasse: 'hjaelpetekst' }, 'Valgfrit. Er feltet tomt, finder appen selv på en titel. Appen finder også selv ud af, om det er et møde, et byggenotat, en påmindelse eller andet.'),
    h('button', { type: 'submit' }, ikon('send'), 'Send'),
    // En afbrudt optagelse kan vente. Den ligger i Afventer.
    note.afbrudt ? h('button', { type: 'button', klasse: 'hvid', vedTryk: tilForsiden }, ikon('tilbage'), 'Til forsiden') : null,
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    navngivOgSend(note.id, felt.value);
  });
  // En lydfil er gemt og venter under Afventer, hvis man går tilbage.
  return [erFil ? topMedTilbage(tilForsiden) : h('header', { klasse: 'top' }, ordmaerke()), beskedElement(), form];
}

/** De valgte lydfiler som en liste, der kan ordnes, før de gemmes som én note. */
function skaermFiler() {
  const liste = t.filListe ?? [];
  if (!liste.length) {
    t.visning = 'start';
    return skaermStart();
  }
  const kendt = liste.every((f) => Number.isFinite(f.kontrol.varighedMs));
  const ialt = liste.reduce((sum, f) => sum + (f.kontrol.varighedMs ?? 0), 0);
  const lille = (ikonNavn, label, vedTryk, disabled = false) => h('button', { type: 'button', klasse: 'ikon-knap', 'aria-label': label, vedTryk, disabled }, ikon(ikonNavn));
  const raekker = liste.map(({ noegle, kontrol }, i) => {
    const navn = kontrol.filnavn || 'Lydfil';
    const meta = [formaterVarighed(kontrol.varighedMs), `${formaterMB(kontrol.bytes)} MB`].filter(Boolean).join(' · ');
    return h(
      'li',
      { klasse: 'fil-raekke', 'data-noegle': noegle },
      h('span', { klasse: 'fil-nr', 'aria-hidden': 'true' }, String(i + 1)),
      h('div', { klasse: 'fil-tekst' }, h('p', { klasse: 'fil-navn' }, navn), h('p', { klasse: 'fil-meta' }, meta)),
      h(
        'div',
        { klasse: 'fil-knapper' },
        lille('op', `Flyt ${navn} op`, () => flytFil(i, -1), i === 0),
        lille('ned', `Flyt ${navn} ned`, () => flytFil(i, 1), i === liste.length - 1),
        lille('fjern', `Fjern ${navn}`, () => fjernFil(i)),
      ),
    );
  });
  const samlet = `I alt ${kendt ? formaterVarighed(ialt) : 'ukendt længde'} · ${liste.length} filer`;
  return [
    topMedTilbage(filerTilForsiden),
    h('h1', { klasse: 'titel' }, 'Lydfiler'),
    h('p', { klasse: 'fil-hjaelp' }, 'Filerne bliver til ét referat i denne rækkefølge.'),
    beskedElement(),
    h('ol', { klasse: 'fil-liste', tabindex: '-1', 'aria-label': 'Valgte lydfiler i rækkefølge' }, ...raekker),
    h('p', { klasse: 'fil-ialt' }, samlet),
    t.gemmerFil
      ? venter('Gemmer lydfilerne på telefonen …')
      : h(
        'div',
        { klasse: 'knapper' },
        knap('Tilføj fil', vaelgFil, { klasse: 'hvid', ikonNavn: 'tilfoej' }),
        knap('Næste', gemValgteFiler, { ikonNavn: 'send' }),
      ),
  ];
}

/** Filnavn, varighed og størrelse på den valgte lydfil. */
function filKort(note) {
  const meta = [formaterVarighed(note.varighedMs), Number.isFinite(note.bytes) ? `${formaterMB(note.bytes)} MB` : null].filter(Boolean).join(' · ');
  return h(
    'div',
    { klasse: 'fil-kort' },
    ikon('fil'),
    h('div', {}, h('p', { klasse: 'fil-navn' }, note.filnavn || 'Lydfil'), meta ? h('p', { klasse: 'fil-meta' }, meta) : null),
  );
}

/** En lydfil fra del-menuen, mens den gemmes, eller når den ikke kunne gemmes (fuldt lager, læsefejl). */
function skaermDelt() {
  if (!t.delt) {
    t.visning = 'start';
    return skaermStart();
  }
  const { fil } = t.delt;
  const fejl = Boolean(t.delt.fejl) && !t.gemmerFil;
  return [
    h('header', { klasse: 'top' }, ordmaerke()),
    h('h1', { klasse: 'titel' }, fejl ? 'Lydfilen er ikke gemt' : 'Lydfil fra Del-menuen'),
    fejl ? beskedElement() : null,
    h(
      'div',
      { klasse: 'navn' },
      filKort({ filnavn: fil.name, bytes: fil.size }),
      fejl
        ? h(
          'div',
          { klasse: 'knapper' },
          h('button', { type: 'button', vedTryk: gemDeltFil }, ikon('igen'), 'Prøv igen'),
          h('button', { type: 'button', klasse: 'hvid', vedTryk: delTilForsiden }, ikon('tilbage'), 'Til forsiden'),
          h('button', { type: 'button', klasse: 'hvid', vedTryk: annullerDelt }, 'Annullér'),
        )
        : venter('Gemmer lydfilen på telefonen …'),
    ),
  ];
}

function skaermTekst() {
  const note = t.noter.find((n) => n.id === t.aabenNote);
  if (!note) {
    t.visning = 'start';
    return skaermStart();
  }
  const sender = t.igang.has(note.id) || note.status === STATUS.SENDER_MAIL;
  const fejl = note.fejlType ? mailFejlTekst({ ...note, maaskeSendt: false }) : null;
  const sendt = note.status === STATUS.SENDT;
  const send = note.fejlType === 'login'
    ? knap('Log ind og prøv igen', () => logInd({ id: note.id, handling: sendt ? 'sendIgen' : 'send' }), { ikonNavn: 'person' })
    : sendt ? knap('Send referat igen', () => sendIgen(note.id), { ikonNavn: 'send' })
      : knap('Send til mig', () => sendTilMig(note.id), { ikonNavn: 'send' });
  const advarsel = (tekst) => advarselLinje(tekst, { role: 'alert' });
  return [
    h(
      'div',
      { klasse: 'tekst-skaerm' },
      topMedTilbage(tilbage),
      noteTitel(note.titel || 'Teksten'),
      h('p', { klasse: 'undertitel' }, formaterDato(note.oprettet)),
      beskedElement(),
      fejl ? advarsel(fejl) : null,
      note.maaskeSendt ? advarsel(BESKEDER.maaskeSendt) : null,
      hulBesked(note) ? advarsel(hulBesked(note)) : null,
      referatVisning(note),
    ),
    h(
      'div',
      { klasse: 'vaerktoej' },
      ...(sender
        ? [venter('Sender mail …')]
        : [
          note.maaskeSendt && !sendt ? knap('Jeg har fået mailen', () => bekraeftSendt(note.id), { klasse: 'tonet', ikonNavn: 'tjek' }) : null,
          send,
        ]),
    ),
  ];
}

/**
 * Telefonens egen tilbage (Android-knappen og swipe). Under en optagelse, og mens en fil gemmes, sker der intet,
 * så en optagelse aldrig afbrydes ved et uheld. Ellers som Tilbage-knappen øverst.
 */
function vedTelefonTilbage() {
  if (t.visning === 'optager' || optager.erAktiv() || t.starter || t.gemmerFil) {
    tilbageStyring.synk(t.visning, t.fraVisning);
    return;
  }
  if (t.visning === 'tekst') tilbage();
  else if (t.visning === 'delt') delTilForsiden();
  else if (t.visning === 'filer') filerTilForsiden();
  else if (t.visning !== 'start') tilForsiden();
}

const tilbageStyring = lavTilbage({ vedTilbage: vedTelefonTilbage });

let forrigeVisning = null;

// Faste dele (bundlinjer) og optageskærmen, som har sin egen faste bundlinje, løftes ikke med. Ellers ville Optag hoppe.
const LOEFTES_IKKE = '.bund, .bund-status, .vaerktoej, .optager';

app.addEventListener('animationend', (e) => { if (e.target === app) app.classList.remove('ind'); });

function tegn() {
  tegnetBesked = null;
  let indhold;
  if (t.visning === 'optager') indhold = skaermOptager();
  else if (t.visning === 'tekst') indhold = skaermTekst();
  else if (t.visning === 'navn') indhold = skaermNavn();
  else if (t.visning === 'tidligere') indhold = skaermTidligere();
  else if (t.visning === 'fremdrift') indhold = skaermFremdrift();
  else if (t.visning === 'information') indhold = skaermInformation();
  else if (t.visning === 'feedback') indhold = skaermFeedback();
  else if (t.visning === 'delt') indhold = skaermDelt();
  else if (t.visning === 'filer') indhold = skaermFiler();
  // Kontoen kan være væk efter en koldstart. Optagelse skal stadig kunne startes, også uden net.
  else if (!login.harVaeretLoggetInd() && t.noter.length === 0) indhold = skaermLogin();
  else indhold = skaermStart();
  for (const [meta, farve] of TEMA) meta?.setAttribute('content', t.visning === 'optager' ? NAT : farve);
  // En note, der bliver færdig i baggrunden, tegner skærmen på ny. Skriver brugeren, skal feltet beholde fokus.
  const aktivt = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName) ? document.activeElement : null;
  const markering = aktivt && [aktivt.id, aktivt.selectionStart, aktivt.selectionEnd];
  app.replaceChildren(...indhold.filter(Boolean));
  sidsteBesked = tegnetBesked;
  if (t.visning === 'optager') kurve.vis(app.querySelector('canvas.kurve'));
  if (t.visning !== forrigeVisning) {
    // En ny skærm toner ind og løfter sig en smule. Ikke ved appens første tegning, og ikke når samme skærm tegnes igen.
    if (forrigeVisning !== null) {
      app.classList.remove('ind');
      void app.offsetWidth;
      app.classList.add('ind');
      for (const barn of app.children) if (!barn.matches(LOEFTES_IKKE)) barn.classList.add('loeft');
    }
    forrigeVisning = t.visning;
    window.scrollTo(0, 0);
  }
  // Hver underskærm ligger et skridt inde i historikken, så telefonens tilbage fører hertil og ikke ud af appen.
  tilbageStyring.synk(t.visning, t.fraVisning);
  // Skærmen holdes tændt, mens et referat sendes. Kaster aldrig.
  vaagen.saet(afsendelseIGang());
  holdVentetidOpdateret();
  // Tastaturet åbnes med det samme, så navnet kan skrives med én hånd.
  if (t.visning === 'navn') document.getElementById('titel')?.focus();
  else if (markering) {
    const [id, fra, til] = markering;
    const felt = document.getElementById(id);
    if (felt) {
      felt.focus();
      felt.setSelectionRange(fra, til);
    }
  }
}

// Start

async function genoptagEfterLogin() {
  const raa = localStorage.getItem(EFTER_LOGIN);
  if (!raa || !login.harKonto()) return;
  localStorage.removeItem(EFTER_LOGIN);
  const { id, handling } = JSON.parse(raa);
  if (handling === 'sendIgen') {
    if (!(await lager.hentNote(id))) return;
    await lager.opdaterNote(id, { fejlType: undefined });
    t.visning = 'tidligere';
    await sendIgen(id);
  } else if (handling === 'send') {
    const note = await lager.hentNote(id);
    if (!note) return;
    await lager.opdaterNote(id, { fejlType: undefined });
    t.visning = 'tekst';
    t.aabenNote = id;
    // En mulig dobbelt mail skal brugeren selv tage stilling til.
    if (note.maaskeSendt) await opdater();
    else await sendTilMig(id);
  } else {
    await behandlOgSend(id);
  }
}

/** Optagelser, der kører i en anden fane eller i den installerede app. null, når det ikke kan ses. */
async function optagelserAndetSted() {
  if (!navigator.locks?.query) return null;
  try {
    const { held = [] } = await navigator.locks.query();
    return new Set(held.map((l) => l.name).filter((n) => n?.startsWith(LAAS_PRAEFIKS)).map((n) => n.slice(LAAS_PRAEFIKS.length)));
  } catch {
    return null;
  }
}

// På iPhone tager telefonen mikrofonen, før appen meldes skjult. Derfor regnes en afbrydelse lige før med.
const STOPPET_VINDUE_MS = 10 * 1000;
const advaretOm = new Set();
let sidstAfbrudt = null; // { id, tid }

/** Én notifikation pr. afbrydelse. Giver true, hvis den blev vist. */
function advarStoppet(id) {
  if (!id || advaretOm.has(id)) return false;
  advaretOm.add(id);
  notifikationer.vis('stoppet', id);
  return true;
}

/** En ny del er startet: en senere afbrydelse skal give en ny notifikation. */
function nyDelStartet(id) {
  advaretOm.delete(id);
  sidstAfbrudt = null;
}

document.addEventListener('visibilitychange', () => {
  // Appen viser selv, hvordan det står. Gamle notifikationer om den fjernes.
  if (document.visibilityState === 'visible') {
    fejletVist = false;
    // Telefonen slipper skærmlåsen, når appen skjules. Sendes der stadig, tages den igen.
    vaagen.igen();
    notifikationer.luk();
    // Brugeren kan have slået notifikationer til i telefonens indstillinger.
    if (t.visning === 'information') tegn();
    return;
  }
  if (document.visibilityState !== 'hidden') return;
  if (optager.erAktiv()) {
    // Har brugeren lige trykket Stop, er der intet at advare om.
    const grund = optager.afsluttesMed();
    if (!grund || grund === 'afbrudt') advarStoppet(optager.aktivId());
    return;
  }
  if (sidstAfbrudt && Date.now() - sidstAfbrudt.tid < STOPPET_VINDUE_MS && advarStoppet(sidstAfbrudt.id)) return;
  // Telefonen kan stoppe appen i baggrunden. Så bliver referatet først færdigt, når appen åbnes igen.
  if (afsendelseIGang()) notifikationer.vis('ikkeSendtEndnu');
});

/**
 * Et tryk på en notifikation (sw.js). Skærmen skiftes kun fra forsiden, så intet, brugeren er i gang med,
 * forsvinder. 'navn' åbner navneskærmen for en gemt optagelse, så den kan fortsættes; findes den ikke, bliver
 * forsiden. 'tidligere' åbner Tidligere optagelser. 'start' er forsiden, hvor noten står under Afventer.
 */
async function aabnFraNotifikation(maal, id) {
  if (t.visning !== 'start' || t.starter || t.gemmerFil || optager.erAktiv()) return;
  if (maal === 'tidligere') {
    aabnTidligere();
    return;
  }
  if (maal !== 'navn' || typeof id !== 'string') return;
  const note = await lager.hentNote(id).catch(() => null);
  if (note?.status !== STATUS.GEMT || note.slettet || t.visning !== 'start' || optager.erAktiv()) return;
  aabnNavn(id);
}

/** Blev appen åbnet af et tryk på en notifikation, står målet i adressen. Adressen ryddes, så det ikke gentages. */
async function aabnFraAdresse() {
  const s = new URLSearchParams(location.search);
  const maal = s.get('aabn');
  if (maal === null) return;
  history.replaceState(null, '', location.pathname);
  await aabnFraNotifikation(maal, s.get('id'));
}

navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.aabn) aabnFraNotifikation(e.data.aabn, e.data.id).catch(() => {});
});

// En afbrudt optagelse åbnes direkte ved start, hvis den er fra den sidste halve time. Ældre ligger i Afventer.
const NYLIG_AFBRUDT_MS = 30 * 60 * 1000;

/** Er appen i gang med noget, må den ikke skifte til Microsoft. */
function nogetIGang() {
  return t.visning !== 'start' || t.starter || t.gemmerFil || optager.erAktiv() || t.igang.size > 0
    || t.noter.some((n) => n.status === STATUS.SENDER || n.status === STATUS.SENDER_MAIL);
}

async function tjekLoginVedStart() {
  // Aldrig logget ind eller logget ud: ingen fornyelse uden tryk. Uden optagelser vises login-skærmen.
  if (!login.harVaeretLoggetInd()) {
    t.loginStatus = 'nej';
    await opdater();
    return;
  }
  let status = await login.tjekLogin();
  // Uden net kan login ikke ses eller fornys. Så vises intet.
  if (status === 'nej' && !navigator.onLine) status = 'ukendt';
  if (status === 'nej' && !nogetIGang()) {
    // Appen skifter til Microsoft og tilbage. Imens kan Optag ikke trykkes, så skiftet aldrig afbryder en optagelse.
    t.fornyer = true;
    tegn();
    try {
      await login.fornyStille(() => !nogetIGang());
    } finally {
      t.fornyer = false;
    }
  }
  t.loginStatus = status === 'ukendt' ? null : status;
  if (status === 'ja') {
    await forloeb.sendVentende();
    sendGemtFeedback();
  }
  await opdater();
}

async function start() {
  await login.init().catch(() => {});
  try {
    t.noter = await forloeb.genoptag(optagelserAndetSted);
  } catch {
    t.noter = [];
  }
  // Blev appen lukket midt i en optagelse, skal det være det første, man ser.
  const nylig = (n) => Date.now() - (n.sidstAktiv ?? n.oprettet ?? 0) < NYLIG_AFBRUDT_MS;
  const afbrudtNote = t.noter.find((n) => n.status === STATUS.GEMT && n.afbrudt && !n.navngivet && nylig(n));
  if (afbrudtNote) {
    t.visning = 'navn';
    t.navnNote = afbrudtNote.id;
    visFejl('afbrudt');
  }
  tegn();
  await aabnFraAdresse().catch(() => {});
  document.body.dataset.klar = '1';
  // Beder telefonen om ikke at slette optagelserne. Afgøres af telefonen.
  navigator.storage?.persist?.().catch(() => {});
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  await modtagDeltFil().catch(() => {});
  await genoptagEfterLogin();
  await tjekLoginVedStart().catch(() => {});
}

// Gemt feedback sendes, så snart nettet er tilbage.
window.addEventListener('online', sendGemtFeedback);
start();
