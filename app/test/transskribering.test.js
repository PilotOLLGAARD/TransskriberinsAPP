import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendLyd, sendReferat, hentMedFremdrift, REFERAT_TIDSGRAENSE_MS, hentJob, nyJobId, tidsgraense } from '../js/transskribering.js';

const LYD = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/mp4' });

function svarMed(status, krop = {}) {
  return async () => new Response(JSON.stringify(krop), { status });
}

test('sender lyden uændret med bevis og format', async () => {
  let kald;
  const hent = async (url, valg) => {
    kald = { url, valg };
    return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 });
  };
  const svar = await sendLyd(LYD, 'audio/mp4;codecs=mp4a.40.2', 'beviset', {}, hent);
  assert.deepEqual(svar, { tekst: 'Hej' });
  assert.equal(kald.valg.method, 'POST');
  assert.equal(kald.valg.headers.authorization, 'Bearer beviset');
  assert.equal(kald.valg.headers['content-type'], 'audio/mp4;codecs=mp4a.40.2');
  assert.equal(kald.valg.body, LYD);
  assert.match(String(kald.url), /\/transskriber$/);
});

const TILFAELDE = [
  [401, 'login'],
  [403, 'adgang'],
  [411, 'kanIkkeBehandles'],
  [413, 'kanIkkeBehandles'],
  [415, 'kanIkkeBehandles'],
  [422, 'kanIkkeBehandles'],
  [500, 'tjeneste'],
  [502, 'tjeneste'],
  [503, 'tjeneste'],
  [504, 'tjeneste'],
];

for (const [status, type] of TILFAELDE) {
  test(`${status} giver ${type}`, async () => {
    await assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, svarMed(status)), (e) => e.type === type);
  });
}

/** Sætter navigator.onLine under testen (Node har ingen). */
async function medOnLine(vaerdi, fn) {
  const foer = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { onLine: vaerdi }, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    if (foer) Object.defineProperty(globalThis, 'navigator', foer);
    else delete globalThis.navigator;
  }
}

test('netværksfejl uden net giver net ("Ingen forbindelse"); med net giver den forbindelse ("Forbindelsen blev afbrudt")', async () => {
  const hent = async () => { throw new TypeError('Failed to fetch'); };
  await medOnLine(false, () => assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, hent), (e) => e.type === 'net'));
  await medOnLine(true, () => assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, hent), (e) => e.type === 'forbindelse'));
  await medOnLine(false, () => assert.rejects(sendReferat({ tekster: ['a'] }, 'b', hent), (e) => e.type === 'net'));
  await medOnLine(true, () => assert.rejects(sendReferat({ tekster: ['a'] }, 'b', hent), (e) => e.type === 'forbindelse'));
});

test('200 uden tekst giver tjeneste', async () => {
  await assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, svarMed(200, {})), (e) => e.type === 'tjeneste');
});

test('200 med vrøvl giver tjeneste', async () => {
  const hent = async () => new Response('ikke json', { status: 200 });
  await assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, hent), (e) => e.type === 'tjeneste');
});

test('tom tekst er et gyldigt svar', async () => {
  assert.deepEqual(await sendLyd(LYD, 'audio/mp4', 'b', {}, svarMed(200, { tekst: '' })), { tekst: '' });
});

test('sender titel, varighed og tidspunkt som headere', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }); };
  await sendLyd(LYD, 'audio/mp4', 'b', { titel: 'Byggenotat E/F Nørrehus 🏗️', varighedMs: 12400, oprettet: 1793606700000 }, hent);
  assert.equal(decodeURIComponent(kald.headers['x-titel']), 'Byggenotat E/F Nørrehus 🏗️');
  assert.match(kald.headers['x-titel'], /^[\x20-\x7e]+$/);
  assert.equal(kald.headers['x-varighed'], '12');
  assert.equal(kald.headers['x-optaget'], '1793606700000');
});

test('udelader tomme headere', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }); };
  await sendLyd(LYD, 'audio/mp4', 'b', { titel: '  ' }, hent);
  for (const h of ['x-titel', 'x-varighed', 'x-optaget']) assert.equal(h in kald.headers, false, h);
});

test('returnerer referat, pdf og filnavn', async () => {
  const krop = { tekst: 'Hej', titel: 'T', referat: { opsummering: 'O' }, pdf: 'JVBERg==', filnavn: 'f.pdf' };
  assert.deepEqual(await sendLyd(LYD, 'audio/mp4', 'b', {}, svarMed(200, krop)), krop);
});

test('en ødelagt titel stopper ikke afsendelsen', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }); };
  assert.deepEqual(await sendLyd(LYD, 'audio/mp4', 'b', { titel: 'Tag \uD83C' }, hent), { tekst: 'Hej' });
  assert.ok(decodeURIComponent(kald.headers['x-titel']).startsWith('Tag'));
});

test('x-type sendes, når typen er kendt', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: '' }), { status: 200 }); };
  await sendLyd(LYD, 'audio/mp4', 'b', { type: 'byggenotat' }, hent);
  assert.equal(kald.headers['x-type'], 'byggenotat');
  await sendLyd(LYD, 'audio/mp4', 'b', { type: 'ond\nheader' }, hent);
  assert.equal(kald.headers['x-type'], undefined);
  await sendLyd(LYD, 'audio/mp4', 'b', {}, hent);
  assert.equal(kald.headers['x-type'], undefined);
});

test('x-kun-tekst sendes, når kunTekst er sat', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: 'Del' }), { status: 200 }); };
  assert.deepEqual(await sendLyd(LYD, 'audio/mp4', 'b', { kunTekst: true }, hent), { tekst: 'Del' });
  assert.equal(kald.headers['x-kun-tekst'], '1');
  await sendLyd(LYD, 'audio/mp4', 'b', {}, hent);
  assert.equal(kald.headers['x-kun-tekst'], undefined);
});

test('sendReferat sender JSON med tekster, titel, type, varighed og tidspunkt', async () => {
  let kald;
  const hent = async (url, valg) => { kald = { url: String(url), valg }; return new Response(JSON.stringify({ tekst: 'A B', titel: 'T' }), { status: 200 }); };
  const svar = await sendReferat({ tekster: ['A', 'B'], titel: 'Møde', type: 'moede', varighedMs: 90500, oprettet: 7 }, 'beviset', hent);
  assert.equal(svar.titel, 'T');
  assert.match(kald.url, /\/referat$/);
  assert.equal(kald.valg.method, 'POST');
  assert.equal(kald.valg.headers.authorization, 'Bearer beviset');
  assert.equal(kald.valg.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(kald.valg.body), { tekster: ['A', 'B'], titel: 'Møde', type: 'moede', varighedSek: 91, optaget: 7 });
  assert.ok(kald.valg.signal instanceof AbortSignal);
});

test('uden type sender sendReferat intet typefelt, så serveren selv vælger', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: 'A', titel: 'T' }), { status: 200 }); };
  await sendReferat({ tekster: ['A'], titel: '', type: undefined }, 'b', hent);
  assert.equal('type' in JSON.parse(kald.body), false);
});

test('sendReferat giver samme fejltyper som sendLyd', async () => {
  for (const [status, type] of [[401, 'login'], [403, 'adgang'], [400, 'tjeneste'], [502, 'tjeneste']]) {
    await assert.rejects(sendReferat({ tekster: ['a'] }, 'b', async () => new Response('{}', { status })), (e) => e.type === type, String(status));
  }
  // Med net er det en afbrudt forbindelse, ikke "Ingen forbindelse" (fejlen 17. dec. 2026).
  await assert.rejects(sendReferat({ tekster: ['a'] }, 'b', async () => { throw new TypeError('x'); }), (e) => e.type === 'forbindelse');
});

test('vedSendt gives videre og kaldes, når lyden er sendt', async () => {
  let sendt = 0;
  const hent = async (url, valg) => { valg.vedSendt(); return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }); };
  await sendLyd(LYD, 'audio/mp4', 'b', {}, hent, { vedSendt: () => { sendt++; } });
  assert.equal(sendt, 1);
});

test('afbrydelse udefra giver net', async () => {
  const ctrl = new AbortController();
  const hent = (url, valg) => new Promise((_, afvis) => valg.signal.addEventListener('abort', () => afvis(new DOMException('x', 'AbortError'))));
  const loefte = sendLyd(LYD, 'audio/mp4', 'b', {}, hent, { signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(loefte, (e) => e.type === 'net');
});

test('virker uden AbortSignal.any (iOS 16 og 17.0–17.3)', async () => {
  const any = AbortSignal.any;
  AbortSignal.any = undefined;
  try {
    const hent = async (url, valg) => { assert.ok(valg.signal instanceof AbortSignal); return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }); };
    assert.deepEqual(await sendLyd(LYD, 'audio/mp4', 'b', {}, hent), { tekst: 'Hej' });
    const ctrl = new AbortController();
    const venter = (url, valg) => new Promise((_, afvis) => valg.signal.addEventListener('abort', () => afvis(new DOMException('x', 'AbortError'))));
    const loefte = sendLyd(LYD, 'audio/mp4', 'b', {}, venter, { signal: ctrl.signal });
    ctrl.abort();
    await assert.rejects(loefte, (e) => e.type === 'net');
    assert.ok((await sendReferat({ tekster: ['a'] }, 'b', hent)).tekst);
  } finally {
    AbortSignal.any = any;
  }
});

/** Falsk XMLHttpRequest. haendelser styrer, hvad telefonen melder under upload. */
function falskXhr(haendelser) {
  return class {
    constructor() { this.upload = new EventTarget(); this.status = 0; this.responseText = ''; }
    open() {}
    setRequestHeader() {}
    abort() { this.onabort?.(); }
    send() {
      setTimeout(() => {
        for (const h of haendelser) {
          const { type, ...felter } = h;
          const e = new Event(type);
          Object.assign(e, felter);
          this.upload.dispatchEvent(e);
        }
        this.status = 200;
        this.responseText = JSON.stringify({ tekst: 'Hej' });
        this.onload?.();
      }, 1);
    }
  };
}

for (const [navn, haendelser] of [
  ['upload load', [{ type: 'load' }]],
  ['kun progress til 100 %', [{ type: 'progress', lengthComputable: true, loaded: 10, total: 10 }]],
  ['ingen upload-signaler (som måske på iPhone)', []],
]) {
  test(`vedSendt kaldes præcis én gang, før svaret gives: ${navn}`, async () => {
    const raekke = [];
    const svar = await hentMedFremdrift('/x', { method: 'POST', headers: {}, body: 'lyd', vedSendt: () => raekke.push('sendt') }, falskXhr(haendelser));
    raekke.push('svar');
    assert.deepEqual(raekke, ['sendt', 'svar']);
    assert.equal(svar.status, 200);
  });
}

test('progress under 100 % kalder ikke vedSendt før tid', async () => {
  const raekke = [];
  await hentMedFremdrift('/x', { method: 'POST', headers: {}, body: 'lyd', vedSendt: () => raekke.push('sendt') }, falskXhr([{ type: 'progress', lengthComputable: true, loaded: 5, total: 10 }, { type: 'load' }]));
  assert.deepEqual(raekke, ['sendt']);
});

/** Falsk XMLHttpRequest, der melder upload-fremdrift på bestemte tidspunkter og svarer efter svarEfter ms (eller aldrig). */
function tidsstyretXhr({ fremdrift = [], svarEfter = null }) {
  return class {
    constructor() { this.upload = new EventTarget(); this.status = 0; this.responseText = ''; this.timere = []; }
    open() {}
    setRequestHeader() {}
    abort() { for (const t of this.timere) clearTimeout(t); this.onabort?.(); }
    send() {
      for (const [ms, loaded] of fremdrift) {
        this.timere.push(setTimeout(() => {
          const e = new Event('progress');
          Object.assign(e, { lengthComputable: true, loaded, total: 100 });
          this.upload.dispatchEvent(e);
        }, ms));
      }
      if (svarEfter !== null) {
        this.timere.push(setTimeout(() => {
          this.status = 200;
          this.responseText = JSON.stringify({ tekst: 'Hej' });
          this.onload?.();
        }, svarEfter));
      }
    }
  };
}

const VALG = { method: 'POST', headers: {}, body: 'lyd' };

test('upload, der går i stå, afbrydes, så noten kan prøves igen i stedet for at hænge i 16 minutter', { timeout: 2000 }, async () => {
  const start = Date.now();
  await assert.rejects(
    hentMedFremdrift('/x', { ...VALG, stilleMs: 50 }, tidsstyretXhr({ fremdrift: [[5, 10]] })),
    (e) => e.name === 'AbortError',
  );
  assert.ok(Date.now() - start < 1000);
});

test('upload, der går i stå, giver forbindelse fra sendLyd', { timeout: 2000 }, async () => {
  const hent = (url, valg) => hentMedFremdrift(url, { ...valg, stilleMs: 50 }, tidsstyretXhr({ fremdrift: [[5, 10]] }));
  await assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, hent), (e) => e.type === 'forbindelse');
});

test('langsom upload, der hele tiden kommer videre, afbrydes ikke', async () => {
  const fremdrift = [[10, 10], [40, 20], [70, 30], [100, 40], [130, 50], [160, 100]];
  const svar = await hentMedFremdrift('/x', { ...VALG, stilleMs: 50 }, tidsstyretXhr({ fremdrift, svarEfter: 400 }));
  assert.equal(svar.status, 200);
});

test('når hele lyden er sendt, venter appen på serveren uden at afbryde', async () => {
  const svar = await hentMedFremdrift('/x', { ...VALG, stilleMs: 50 }, tidsstyretXhr({ fremdrift: [[5, 100]], svarEfter: 300 }));
  assert.equal(svar.status, 200);
});

test('melder telefonen aldrig fremdrift (som måske på iPhone), afbrydes der ikke', async () => {
  const svar = await hentMedFremdrift('/x', { ...VALG, stilleMs: 50 }, tidsstyretXhr({ svarEfter: 300 }));
  assert.equal(svar.status, 200);
});

test('Googles dagsgrænse (503 med kvote) giver kvote, også for referatet af flere dele', async () => {
  const kvote = async () => new Response(JSON.stringify({ fejl: 'kvote' }), { status: 503 });
  await assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, kvote), (e) => e.type === 'kvote');
  await assert.rejects(sendReferat({ tekster: ['A'] }, 'b', kvote), (e) => e.type === 'kvote');
});

test('for lang optagelse (413 med for-lang) giver forLangUdelt, ikke kanIkkeBehandles', async () => {
  // Serveren afviser kun en hel lyd over 2½ time: appen sender den kun hel, når den ikke kan deles.
  const forLang = async () => new Response(JSON.stringify({ fejl: 'for-lang' }), { status: 413 });
  await assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, forLang), (e) => e.type === 'forLangUdelt');
  const forStor = async () => new Response(JSON.stringify({ fejl: 'kan-ikke-behandles' }), { status: 413 });
  await assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, forStor), (e) => e.type === 'kanIkkeBehandles');
});

test('teksten uden referat gives videre med referatMangler', async () => {
  const svar = await sendLyd(LYD, 'audio/mp4', 'b', {}, async () => Response.json({ tekst: 'Hej', referatMangler: true }));
  assert.deepEqual(svar, { tekst: 'Hej', referatMangler: true });
});

test('vedFremdrift får sendte og samlede bytes, mens lyden sendes', async () => {
  const meldt = [];
  await hentMedFremdrift('/x', { ...VALG, vedFremdrift: (sendt, ialt) => meldt.push([sendt, ialt]) }, tidsstyretXhr({ fremdrift: [[5, 30], [10, 60], [15, 100]], svarEfter: 40 }));
  assert.deepEqual(meldt, [[30, 100], [60, 100], [100, 100]]);
});

test('vedFremdrift kaldes ikke uden kendt størrelse, og en fejl i den stopper ikke afsendelsen', async () => {
  const meldt = [];
  await hentMedFremdrift('/x', { ...VALG, vedFremdrift: (...a) => meldt.push(a) }, falskXhr([{ type: 'progress', lengthComputable: false, loaded: 5, total: 0 }, { type: 'load' }]));
  assert.deepEqual(meldt, []);
  const svar = await hentMedFremdrift('/x', { ...VALG, vedFremdrift: () => { throw new Error('ups'); } }, tidsstyretXhr({ fremdrift: [[5, 50]], svarEfter: 30 }));
  assert.equal(svar.status, 200);
});

test('sendLyd giver vedFremdrift videre', async () => {
  let givet;
  const hent = async (url, valg) => { givet = valg.vedFremdrift; return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }); };
  const vedFremdrift = () => {};
  await sendLyd(LYD, 'audio/mpeg', 'b', { varighedMs: 61_000 }, hent, { vedFremdrift });
  assert.equal(givet, vedFremdrift);
});

test('sendLyd melder, at appen forstår referatMangler', async () => {
  let headers;
  const hent = async (url, valg) => { headers = valg.headers; return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }); };
  await sendLyd(LYD, 'audio/mp4', 'b', {}, hent);
  assert.equal(headers['x-referat-mangler'], '1');
});

// Lange optagelser i bidder

test('x-afsnit sendes kun sammen med kunTekst og afsnit', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: 'Del', afsnit: [{ sek: 0, tekst: 'Del' }] }), { status: 200 }); };
  const svar = await sendLyd(LYD, 'audio/mp4', 'b', { kunTekst: true, afsnit: true, varighedMs: 1800000 }, hent);
  assert.deepEqual(svar.afsnit, [{ sek: 0, tekst: 'Del' }]);
  assert.equal(kald.headers['x-afsnit'], '1');
  assert.equal(kald.headers['x-varighed'], '1800');
  await sendLyd(LYD, 'audio/mp4', 'b', { afsnit: true }, hent);
  assert.equal(kald.headers['x-afsnit'], undefined);
});

test('lyd, som Googles filter blokerer (422 blokeret), giver blokeret', async () => {
  await assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', {}, svarMed(422, { fejl: 'blokeret' })), (e) => e.type === 'blokeret');
});

test('sendReferat sender dele i stedet for tekster', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: 'A' }), { status: 200 }); };
  const dele = [{ filnavn: 'a.m4a', bidder: [{ startSek: 0, overlapSek: 0, varighedSek: 10, tekst: 'A' }] }];
  await sendReferat({ dele, titel: 'T', varighedMs: 10000 }, 'b', hent);
  assert.deepEqual(JSON.parse(kald.body), { dele, titel: 'T', varighedSek: 10 });
});

test('referatet af en lang optagelse må tage op til 4 minutter', () => {
  assert.equal(REFERAT_TIDSGRAENSE_MS, 4 * 60 * 1000);
});

test('x-smaabidder sendes, når appen kan dele en blokeret bid', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: 'Del' }), { status: 200 }); };
  await sendLyd(LYD, 'audio/mp4', 'b', { kunTekst: true, afsnit: true, smaabidder: true }, hent);
  assert.equal(kald.headers['x-smaabidder'], '1');
  await sendLyd(LYD, 'audio/mp4', 'b', { kunTekst: true, afsnit: true }, hent);
  assert.equal(kald.headers['x-smaabidder'], undefined);
});

test('x-reserve sendes, når appen beder om den anden model', async () => {
  let kald;
  const hent = async (url, valg) => { kald = valg; return new Response(JSON.stringify({ tekst: 'Del' }), { status: 200 }); };
  await sendLyd(LYD, 'audio/mp4', 'b', { kunTekst: true, afsnit: true, reserve: true }, hent);
  assert.equal(kald.headers['x-reserve'], '1');
  await sendLyd(LYD, 'audio/mp4', 'b', { kunTekst: true, afsnit: true }, hent);
  assert.equal(kald.headers['x-reserve'], undefined);
  // Også en hel optagelse, der kom tom tilbage: serveren læser headeren uanset x-kun-tekst.
  await sendLyd(LYD, 'audio/mp4', 'b', { reserve: true }, hent);
  assert.equal(kald.headers['x-reserve'], '1');
});

test('/referat med 411, 413 eller 415 er ikke lydens skyld: tjeneste, ikke kanIkkeBehandles', async () => {
  // Fund 15. dec. 2026: Prøv igen efter kanIkkeBehandles sender de ulæselige bidder igen og koster penge.
  for (const status of [411, 413, 415]) {
    const hent = async () => new Response(JSON.stringify({ fejl: 'kan-ikke-behandles' }), { status });
    await assert.rejects(sendReferat({ tekster: ['A'] }, 'b', hent), (e) => e.type === 'tjeneste', `status ${status}`);
  }
});

// Fejlen 17. dec. 2026: skærmen låste, og iOS lukkede forbindelsen ca. 48 s efter Send, mens serveren arbejdede.
// Med et job-id henter appen svaret bagefter med korte kald (GET /job/<id>) i stedet for at starte forfra.

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

/** Falske svar fra GET /job i rækkefølge. Et Error kastes som netværksfejl. */
function jobSvar(...raekke) {
  const kald = [];
  const hent = async (url, valg) => {
    kald.push({ url: String(url), valg });
    const n = raekke.length > 1 ? raekke.shift() : raekke[0];
    if (n instanceof Error) throw n;
    return new Response(JSON.stringify(n.krop ?? {}), { status: n.status });
  };
  return { hent, kald };
}

test('nyJobId giver et tilfældigt UUID, også uden crypto.randomUUID (iOS før 15.4)', () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(nyJobId(), uuid);
  const foer = crypto.randomUUID;
  crypto.randomUUID = undefined;
  try {
    const a = nyJobId();
    assert.match(a, uuid);
    assert.notEqual(a, nyJobId());
  } finally {
    crypto.randomUUID = foer;
  }
});

test('job-id sendes som x-job', async () => {
  let headere;
  await sendLyd(LYD, 'audio/mp4', 'b', { job: ID }, async (url, valg) => { headere = valg.headers; return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }); });
  assert.equal(headere['x-job'], ID);
  let referatHeadere;
  await sendReferat({ tekster: ['a'], job: ID }, 'b', async (url, valg) => { referatHeadere = valg.headers; return new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }); });
  assert.equal(referatHeadere['x-job'], ID);
});

test('lukkes forbindelsen, efter lyden er sendt, hentes svaret med GET /job uden at sende lyden igen', async () => {
  let sendt = 0;
  const hent = async (url, valg) => { sendt++; valg.vedSendt(); throw new TypeError('Load failed'); };
  const job = jobSvar(new TypeError('stadig låst'), { status: 202, krop: { status: 'koerer' } }, { status: 200, krop: { tekst: 'Hej', referat: { opsummering: 'R' } } });
  const svar = await medOnLine(true, () => sendLyd(LYD, 'audio/mp4', 'beviset', { job: ID }, hent, { hentJobKald: job.hent, pauseMs: 1 }));
  assert.equal(svar.tekst, 'Hej');
  assert.equal(sendt, 1);
  assert.equal(job.kald.length, 3);
  assert.match(job.kald[0].url, new RegExp(`/job/${ID}$`));
  assert.equal(job.kald[0].valg.headers.authorization, 'Bearer beviset');
});

test('lukkes forbindelsen, før lyden er sendt, spørges der ikke efter jobbet', async () => {
  const hent = async () => { throw new TypeError('Load failed'); };
  const job = jobSvar({ status: 200, krop: { tekst: 'Hej' } });
  await medOnLine(true, () => assert.rejects(sendLyd(LYD, 'audio/mp4', 'b', { job: ID }, hent, { hentJobKald: job.hent, pauseMs: 1 }), (e) => e.type === 'forbindelse'));
  assert.equal(job.kald.length, 0);
});

test('/referat: lukkes forbindelsen, hentes referatet med GET /job', async () => {
  const hent = async () => { throw new TypeError('Load failed'); };
  const job = jobSvar({ status: 200, krop: { tekst: 'Hej', referat: {} } });
  const svar = await medOnLine(true, () => sendReferat({ tekster: ['a'], job: ID }, 'b', hent, { hentJobKald: job.hent, pauseMs: 1 }));
  assert.equal(svar.tekst, 'Hej');
});

test('hentJob: et ukendt job (fx en anden server eller genstart) giver forbindelse efter tre forsøg, så noten sendes forfra', async () => {
  const job = jobSvar({ status: 404, krop: { fejl: 'ukendt-job' } });
  await medOnLine(true, () => assert.rejects(hentJob(ID, 'b', { hent: job.hent, pauseMs: 1 }), (e) => e.type === 'forbindelse' && e.ukendtJob === true));
  assert.equal(job.kald.length, 3);
  const en = jobSvar({ status: 404 });
  await assert.rejects(hentJob(ID, 'b', { hent: en.hent, pauseMs: 1, maksUkendt: 1 }), (e) => e.ukendtJob === true);
  assert.equal(en.kald.length, 1);
});

test('hentJob: serverens fejl og login gives videre som ved afsendelse', async () => {
  await assert.rejects(hentJob(ID, 'b', { hent: jobSvar({ status: 401 }).hent, pauseMs: 1 }), (e) => e.type === 'login');
  await assert.rejects(hentJob(ID, 'b', { hent: jobSvar({ status: 422, krop: { fejl: 'kan-ikke-behandles' } }).hent, pauseMs: 1 }), (e) => e.type === 'kanIkkeBehandles');
  await assert.rejects(hentJob(ID, 'b', { hent: jobSvar({ status: 503, krop: { fejl: 'kvote' } }).hent, pauseMs: 1 }), (e) => e.type === 'kvote');
});

test('hentJob: netfejl undervejs prøves igen, og uden net til sidst siges "Ingen forbindelse"', async () => {
  const job = jobSvar(new TypeError('x'), new TypeError('x'), { status: 200, krop: { tekst: 'Hej' } });
  assert.equal((await hentJob(ID, 'b', { hent: job.hent, pauseMs: 1 })).tekst, 'Hej');
  const altid = jobSvar(new TypeError('x'));
  await medOnLine(true, () => assert.rejects(hentJob(ID, 'b', { hent: altid.hent, pauseMs: 1 }), (e) => e.type === 'forbindelse'));
  assert.equal(altid.kald.length, 10, 'giver op efter 10 netfejl i træk (ca. 30 s)');
  const uden = jobSvar(new TypeError('x'));
  await medOnLine(false, () => assert.rejects(hentJob(ID, 'b', { hent: uden.hent, pauseMs: 1 }), (e) => e.type === 'net'));
  assert.equal(uden.kald.length, 1, 'uden net: "Ingen forbindelse" med det samme');
  const tid = jobSvar(new TypeError('x'));
  await medOnLine(true, () => assert.rejects(hentJob(ID, 'b', { hent: tid.hent, pauseMs: 1, maksMs: 30, maksNetfejl: 1e9 }), (e) => e.type === 'forbindelse'));
});

test('hentJob: Slet stopper ventetiden', async () => {
  const ctrl = new AbortController();
  const job = jobSvar({ status: 202 });
  const loefte = hentJob(ID, 'b', { hent: job.hent, pauseMs: 1, signal: ctrl.signal });
  setTimeout(() => ctrl.abort(), 20);
  await assert.rejects(loefte, (e) => e.type === 'net');
});

test('tidsgraense virker uden AbortSignal.timeout (iOS 15)', async () => {
  const foer = AbortSignal.timeout;
  AbortSignal.timeout = undefined;
  try {
    const s = tidsgraense(20);
    assert.equal(s.aborted, false);
    await new Promise((ok) => setTimeout(ok, 60));
    assert.equal(s.aborted, true);
    assert.deepEqual(await sendLyd(LYD, 'audio/mp4', 'b', {}, async () => new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 })), { tekst: 'Hej' });
    assert.ok((await sendReferat({ tekster: ['a'] }, 'b', async () => new Response(JSON.stringify({ tekst: 'Hej' }), { status: 200 }))).tekst);
  } finally {
    AbortSignal.timeout = foer;
  }
});

test('kommer appen frem igen efter at have været skjult, afbrydes ventetiden på et job, så svaret hentes med det samme', async () => {
  const synlighed = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const Xhr = tidsstyretXhr({ fremdrift: [[1, 100]] });
  const loefte = hentMedFremdrift('/x', { ...VALG, genoptag: true, synlighed }, Xhr);
  await new Promise((ok) => setTimeout(ok, 20));
  synlighed.visibilityState = 'hidden';
  synlighed.dispatchEvent(new Event('visibilitychange'));
  synlighed.visibilityState = 'visible';
  synlighed.dispatchEvent(new Event('visibilitychange'));
  await assert.rejects(loefte, (e) => e.name === 'AbortError');
});

test('uden job afbrydes intet, når appen kommer frem igen', async () => {
  const synlighed = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const loefte = hentMedFremdrift('/x', { ...VALG, synlighed }, tidsstyretXhr({ fremdrift: [[1, 100]], svarEfter: 60 }));
  await new Promise((ok) => setTimeout(ok, 20));
  synlighed.visibilityState = 'hidden';
  synlighed.dispatchEvent(new Event('visibilitychange'));
  synlighed.visibilityState = 'visible';
  synlighed.dispatchEvent(new Event('visibilitychange'));
  assert.equal((await loefte).status, 200);
});
