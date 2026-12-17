// Feedback fra medarbejderen til Rasmus.
//
// Sendes som en almindelig mail fra medarbejderens egen konto via Microsoft Graph, med samme tilladelse som
// referatet (Mail.Send, delegeret). Serveren og AI'en er ikke med: intet sendes til Google, og intet gemmes
// andre steder end på telefonen, til Microsoft har taget imod mailen. Afsenderens navn og mail følger af sig selv.

import { GRAPH_URL } from './konfig.js';
import { SendFejl, kombinerSignaler, tidsgraense } from './transskribering.js';

export const FEEDBACK_TIL = 'rw@ollgaard.dk';
export const FEEDBACK_EMNE = 'Feedback på transskriberingsappen';
export const MAKS_TEGN = 2000;
export const ADVARSEL_EMNE = 'Advarsel fra transskriberingsappen: Google kunne ikke læse lyden';

const KOE_NOEGLE = 'feedbackKoe';
const TIDSGRAENSE_MS = 30 * 1000;
const TIDSZONE = 'Europe/Copenhagen';

/** Teksten uden kontroltegn (linjeskift og tab bevares). null, hvis den er tom eller over 2.000 tegn. */
export function renFeedback(tekst) {
  // eslint-disable-next-line no-control-regex
  const ren = String(tekst ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/[ \t]+$/gm, '').trim();
  if (!ren || ren.length > MAKS_TEGN) return null;
  return ren;
}

/** Kort telefontype ud fra browserens oplysninger, fx "iPhone (iOS 18.1)" eller "Android 15 (SM-S911B)". */
export function telefonType(ua = globalThis.navigator?.userAgent ?? '') {
  const ios = /\b(iPhone|iPad|iPod)\b.*? OS (\d+)[_.](\d+)/.exec(ua);
  if (ios) return `${ios[1]} (iOS ${ios[2]}.${ios[3]})`;
  const android = /Android (\d+(?:\.\d+)?)(?:; ([^;)]+))?/.exec(ua);
  if (android) {
    const model = android[2]?.trim();
    // Nyere Chrome skjuler modellen og skriver "K".
    return model && model !== 'K' ? `Android ${android[1]} (${model})` : `Android ${android[1]}`;
  }
  if (/Windows/.test(ua)) return 'Computer (Windows)';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Computer (Mac)';
  if (/Linux/.test(ua)) return 'Computer (Linux)';
  return 'Ukendt';
}

const UDFALD = {
  reddet: 'Referatet kom igennem (lyden blev sendt i mindre bidder eller som WAV).',
  huller: 'Referatet kom igennem med markerede huller.',
  fejlet: 'Ingen del af lyden kunne læses. Medarbejderen har fået besked om at trykke Prøv igen.',
};
// Kun tal og korte koder kommer med: aldrig titel, tekst, filnavn eller mailadresser.
const kodeTekst = (v) => String(v ?? '').replace(/[^A-Za-z0-9 .,:;_()?/+=-]/g, '?').slice(0, 120);

/**
 * Advarslen til Rasmus, når Google ikke kunne læse lyd (fejlen 15. dec. 2026). Sendes fra medarbejderens egen konto
 * som feedback, men har kun tal og koder: udfald, længde, størrelse, format og filens opbygning.
 */
export function lavAdvarselTekst(info = {}) {
  const tal = (v) => (Number.isFinite(v) ? v : '?');
  const min = Number.isFinite(info.varighedMs) ? (info.varighedMs / 60000).toFixed(1) : '?';
  const mb = Number.isFinite(info.bytes) ? (info.bytes / 1e6).toFixed(1) : '?';
  const fil = info.fil && typeof info.fil === 'object'
    ? Object.entries(info.fil).map(([k, v]) => `${kodeTekst(k)}=${kodeTekst(v)}`).join('; ')
    : 'ukendt';
  return [
    UDFALD[info.udfald] ?? 'Ukendt udfald.',
    '',
    `Udfald: ${kodeTekst(info.udfald)}`,
    `Kilde: ${info.kilde === 'fil' || info.kilde === 'filer' ? 'uploadet lydfil' : 'optagelse i appen'} (${tal(info.dele)} del(e))`,
    `Længde: ${min} min., størrelse: ${mb} MB, format: ${kodeTekst(info.mime)}`,
    `Bidder i alt: ${tal(info.bidder)}, afvist af Google: ${tal(info.afvist)}, afvist af filteret: ${tal(info.blokeret)}`,
    `Sendt som WAV: ${tal(info.wav)} (lykkedes: ${tal(info.wavOk)}), afkodning fejlet: ${tal(info.afkodningFejlet)}, huller: ${tal(info.huller)}`,
    `Filens opbygning: ${fil}`,
    '',
    'Se serverens log (gemini-fejl med googleGrund og googleBesked) omkring tidspunktet nedenfor.',
  ].join('\n');
}

/** Mailen som ren tekst: feedbacken først, derefter app-version, telefon og hvornår den blev skrevet. */
export function lavFeedbackMail({ tekst, version, telefon, skrevet, emne = FEEDBACK_EMNE }) {
  const dato = new Date(skrevet ?? Date.now()).toLocaleString('da-DK', {
    timeZone: TIDSZONE, day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
  const content = [
    tekst,
    '',
    '---',
    `App-version: ${version || 'ukendt'}`,
    `Telefon: ${telefon || 'Ukendt'}`,
    `Skrevet: ${dato}`,
  ].join('\n');
  return {
    subject: emne,
    // Ren tekst: Outlook viser præcis det, der blev skrevet, og intet kan blive til HTML.
    body: { contentType: 'Text', content },
    toRecipients: [{ emailAddress: { address: FEEDBACK_TIL } }],
  };
}

/** Sender feedbacken fra brugerens egen konto. Kun 202 er succes. */
export async function sendFeedback({
  tekst, version, telefon, skrevet, emne, bevis, signal, hent = (...a) => fetch(...a), online = globalThis.navigator?.onLine,
}) {
  if (online === false) throw new SendFejl('net');
  let svar;
  try {
    svar = await hent(`${GRAPH_URL}/me/sendMail`, {
      method: 'POST',
      signal: kombinerSignaler([tidsgraense(TIDSGRAENSE_MS), signal]),
      headers: { authorization: `Bearer ${bevis}`, 'content-type': 'application/json' },
      body: JSON.stringify({ message: lavFeedbackMail({ tekst, version, telefon, skrevet, ...(emne ? { emne } : {}) }), saveToSentItems: true }),
    });
  } catch {
    // Feedbacken bliver liggende og prøves igen. I værste fald får Rasmus den to gange.
    throw new SendFejl('net');
  }
  if (svar.status === 401) throw new SendFejl('login');
  if (svar.status !== 202) throw new SendFejl('mailFejl');
}

/**
 * Køen på telefonen. Feedbacken gemmes, før den sendes, og fjernes først, når Microsoft har sagt 202.
 * send(feedback) sender én; sendVentende() giver 'sendt', 'net', 'login' eller 'fejl'.
 */
export function lavFeedbackKoe({ hukommelse = globalThis.localStorage, send, nu = Date.now, noegle = KOE_NOEGLE }) {
  const laes = () => {
    try {
      const v = JSON.parse(hukommelse?.getItem(noegle) ?? '[]');
      return Array.isArray(v) ? v.filter((f) => f && typeof f.tekst === 'string') : [];
    } catch {
      return [];
    }
  };
  /** Kaster, hvis lageret er fuldt. tilfoej lader fejlen gå videre, så appen kan sige det. */
  const skriv = (liste) => {
    if (liste.length) hukommelse?.setItem(noegle, JSON.stringify(liste));
    else hukommelse?.removeItem(noegle);
  };
  let igang = null;

  return {
    antal: () => laes().length,
    tilfoej(tekst) {
      const liste = laes();
      liste.push({ id: `${nu()}-${Math.random().toString(36).slice(2, 8)}`, tekst, skrevet: nu() });
      skriv(liste);
    },
    /** Sender alt, der venter, én ad gangen. Stopper ved den første fejl, så rækkefølgen bevares. */
    sendVentende() {
      // Køen læses igen efter hver feedback, så det, der lægges i imens, kommer med i samme kørsel.
      // Hver feedback sendes højst én gang pr. kørsel, også hvis lageret ikke kan skrives.
      igang ??= (async () => {
        const sendt = new Set();
        try {
          for (;;) {
            const f = laes().find((x) => !sendt.has(x.id));
            if (!f) return 'sendt';
            try {
              await send(f);
            } catch (e) {
              return ['net', 'login'].includes(e?.type) ? e.type : 'fejl';
            }
            sendt.add(f.id);
            try {
              skriv(laes().filter((x) => x.id !== f.id));
            } catch { /* fuldt lager: fjernes næste gang; i værste fald får Rasmus den to gange */ }
          }
        } finally {
          igang = null;
        }
      })();
      return igang;
    },
  };
}
