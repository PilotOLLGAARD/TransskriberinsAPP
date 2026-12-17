'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable } = require('node:stream');
const { lavHandler } = require('../src/handler.js');
const { GeminiFejl } = require('../src/gemini.js');

const OPRINDELSE = 'https://ollgaard.github.io';
const KONFIG = { tilladtOprindelse: OPRINDELSE, maxBytes: 100 };
const AFVISNINGER = [
  ['uden bevis', 401, 'ugyldigt-bevis'],
  ['udløbet', 401, 'udloebet'],
  ['anden tenant', 403, 'forkert-tenant'],
  ['mangler rolle', 403, 'mangler-rolle'],
  ['gæst', 403, 'ikke-medarbejder'],
];

const servere = [];
after(() => servere.forEach((s) => { s.close(); s.closeAllConnections(); }));

function falskGemini(svar = async () => ({ tekst: 'Hej' })) {
  const g = {
    kald: 0,
    modtaget: null,
    async transskriber(strom, valg) {
      g.kald++;
      g.valg = valg;
      const dele = [];
      for await (const d of strom) dele.push(d);
      g.modtaget = Buffer.concat(dele);
      return svar(valg);
    },
  };
  return g;
}

const adgangOk = async () => ({ ok: true });

const REFERAT = {
  titel: 'AI-titel', type: 'moede', kort: false, opsummering: 'HEMMELIGT-REFERAT', hovedpunkter: [], beslutninger: [],
  opgaver: [], fejlOgMangler: [], aabneSpoergsmaal: [], renTekst: '',
};

function falskReferat(svar = async (v) => ({ ...REFERAT, titel: v.titel || REFERAT.titel })) {
  const r = { kald: 0, async lav(valg) { r.kald++; r.valg = valg; return svar(valg); } };
  return r;
}

function falskPdf() {
  const p = {
    kald: 0,
    async lavPdf(valg) { p.kald++; p.valg = valg; return Buffer.from('%PDF-falsk'); },
    filnavn: ({ titel, tidspunkt }) => `${new Date(tidspunkt).toISOString().slice(0, 10)} ${titel}.pdf`,
  };
  return p;
}

function falskDocx(svar = () => Buffer.from('PK-falsk')) {
  const d = { kald: 0, lavDocx(valg) { d.kald++; d.valg = valg; return svar(valg); } };
  return d;
}

async function start({
  konfig = KONFIG, tjekAdgang = adgangOk, gemini = falskGemini(), referat = falskReferat(), pdf = falskPdf(), docx = falskDocx(), job = {},
} = {}) {
  const logs = [];
  const laest = [];
  // docx: false bruger handlerens egen, rigtige Word-del.
  const handler = lavHandler({
    konfig, tjekAdgang, gemini, referat, pdf, ...(docx ? { docx } : {}), log: (o) => logs.push(JSON.stringify(o)), job,
  });
  const server = http.createServer((req, res) => {
    const slut = res.end.bind(res);
    // Node tømmer selv en ulæst krop efter svaret, så det måles, idet svaret sendes.
    res.end = (...a) => { laest.push(req.readableDidRead); return slut(...a); };
    handler(req, res);
  });
  servere.push(server);
  await new Promise((ok) => server.listen(0, ok));
  const adresse = `http://localhost:${server.address().port}`;
  return { adresse, gemini, referat, pdf, docx, logs, laest };
}

function post(adresse, { headers = {}, krop = Buffer.from('lyd'), sti = '/transskriber' } = {}) {
  return fetch(`${adresse}${sti}`, {
    method: 'POST',
    headers: { 'content-type': 'audio/mp4', authorization: 'Bearer x', ...headers },
    body: krop,
  });
}

for (const [navn, status, grund] of AFVISNINGER) {
  test(`fremmed afvises uden Gemini-kald: ${navn}`, async () => {
    const s = await start({ tjekAdgang: async () => ({ ok: false, status, grund }) });
    const svar = await post(s.adresse);
    assert.equal(svar.status, status);
    assert.deepEqual(await svar.json(), { fejl: status === 401 ? 'login-kraeves' : 'ingen-adgang' });
    assert.equal(s.gemini.kald, 0);
    assert.equal(s.referat.kald, 0);
    assert.equal(s.pdf.kald, 0);
    assert.deepEqual(s.laest, [false]);
  });
}

test('nøgler utilgængelige giver 503 uden Gemini-kald', async () => {
  const s = await start({ tjekAdgang: async () => ({ ok: false, status: 503, grund: 'noegler-utilgaengelige' }) });
  const svar = await post(s.adresse);
  assert.equal(svar.status, 503);
  assert.deepEqual(await svar.json(), { fejl: 'tjeneste' });
  assert.equal(s.gemini.kald, 0);
});

test('afvisning sker før format og størrelse', async () => {
  const s = await start({ tjekAdgang: async () => ({ ok: false, status: 401, grund: 'x' }) });
  const svar = await post(s.adresse, { headers: { 'content-type': 'text/plain' }, krop: Buffer.alloc(500) });
  assert.equal(svar.status, 401);
});

test('manglende konfiguration afviser alt', async () => {
  const s = await start({ konfig: null, tjekAdgang: adgangOk });
  const svar = await post(s.adresse);
  assert.equal(svar.status, 500);
  assert.deepEqual(await svar.json(), { fejl: 'server-ikke-klar' });
  assert.equal(s.gemini.kald, 0);
});

test('forkert format giver 415 for medarbejder', async () => {
  const s = await start();
  const svar = await post(s.adresse, { headers: { 'content-type': 'text/plain' } });
  assert.equal(svar.status, 415);
  assert.deepEqual(await svar.json(), { fejl: 'kan-ikke-behandles' });
  assert.equal(s.gemini.kald, 0);
});

test('for stor fil giver 413', async () => {
  const s = await start();
  const svar = await post(s.adresse, { krop: Buffer.alloc(101) });
  assert.equal(svar.status, 413);
  assert.equal(s.gemini.kald, 0);
  assert.deepEqual(s.laest, [false]);
});

test('mangler længde giver 411', async () => {
  const s = await start();
  const status = await new Promise((ok, fejl) => {
    const r = http.request(`${s.adresse}/transskriber`, {
      method: 'POST',
      headers: { 'content-type': 'audio/mp4', authorization: 'Bearer x' },
    }, (svar) => { svar.resume(); ok(svar.statusCode); });
    r.on('error', fejl);
    r.write('lyd');
    r.end();
  });
  assert.equal(status, 411);
  assert.equal(s.gemini.kald, 0);
});

test('strøm større end oplyst afbrydes', async () => {
  const gemini = falskGemini();
  const logs = [];
  const handler = lavHandler({ konfig: KONFIG, tjekAdgang: adgangOk, gemini, log: (o) => logs.push(o) });
  const req = Readable.from([Buffer.alloc(50), Buffer.alloc(50)]);
  Object.assign(req, {
    method: 'POST',
    url: '/transskriber',
    headers: { 'content-type': 'audio/mp4', 'content-length': '10', authorization: 'Bearer x' },
  });
  const svar = await new Promise((ok) => {
    const res = {
      once() {},
      on() {},
      writableFinished: false,
      writeHead(status) { this.status = status; },
      end() { ok(this.status); },
    };
    handler(req, res);
  });
  assert.equal(svar, 413);
});

test('preflight svarer uden Gemini', async () => {
  const s = await start({ tjekAdgang: async () => ({ ok: false, status: 401, grund: 'x' }) });
  const svar = await fetch(`${s.adresse}/transskriber`, {
    method: 'OPTIONS',
    headers: { origin: OPRINDELSE, 'access-control-request-method': 'POST' },
  });
  assert.equal(svar.status, 204);
  assert.equal(svar.headers.get('access-control-allow-origin'), OPRINDELSE);
  assert.match(svar.headers.get('access-control-allow-headers'), /authorization/i);
  for (const h of ['x-titel', 'x-varighed', 'x-optaget', 'x-type']) {
    assert.ok(svar.headers.get('access-control-allow-headers').includes(h), h);
  }
  assert.equal(s.gemini.kald, 0);
});

test('anden oprindelse får ikke CORS-header', async () => {
  const s = await start();
  const svar = await post(s.adresse, { headers: { origin: 'https://ond.example' } });
  assert.equal(svar.headers.get('access-control-allow-origin'), null);
});

test('rigtig oprindelse får CORS-header på svaret', async () => {
  const s = await start();
  const svar = await post(s.adresse, { headers: { origin: OPRINDELSE } });
  assert.equal(svar.headers.get('access-control-allow-origin'), OPRINDELSE);
});

test('klient afbryder stopper Gemini', async () => {
  let afbrudt;
  const stoppet = new Promise((ok) => { afbrudt = ok; });
  const gemini = {
    async transskriber(strom, { signal }) {
      signal.addEventListener('abort', afbrudt);
      await new Promise(() => {});
    },
  };
  const s = await start({ gemini });
  const r = http.request(`${s.adresse}/transskriber`, {
    method: 'POST',
    headers: { 'content-type': 'audio/mp4', 'content-length': '3', authorization: 'Bearer x' },
  });
  r.on('error', () => {});
  r.end('lyd');
  setTimeout(() => r.destroy(), 30);
  await stoppet;
});

test('log indeholder hverken bevis eller tekst', async () => {
  const s = await start({ gemini: falskGemini(async () => ({ tekst: 'HEMMELIG-TEKST' })) });
  await post(s.adresse, { headers: { authorization: 'Bearer HEMMELIGT-BEVIS', 'x-titel': 'HEMMELIG-TITEL' } });
  const alt = s.logs.join('\n');
  assert.ok(!alt.includes('HEMMELIG-TITEL'));
  assert.ok(!alt.includes('HEMMELIGT-REFERAT'));
  assert.ok(!alt.includes('HEMMELIG-TEKST'));
  assert.ok(!alt.includes('HEMMELIGT-BEVIS'));
  assert.ok(alt.includes('referat-kald'));
});

test('gemini-kald logges af Gemini-delen med model, ikke af handleren', async () => {
  // Handleren kender ikke modellen. Gemini-delen logger gemini-kald og evt. model-skift.
  const s = await start();
  await post(s.adresse);
  assert.ok(!s.logs.join('\n').includes('gemini-kald'));
});

test('afvisning logges med grund', async () => {
  const s = await start({ tjekAdgang: async () => ({ ok: false, status: 403, grund: 'mangler-rolle' }) });
  await post(s.adresse);
  assert.ok(s.logs.join('\n').includes('"haendelse":"adgang-afvist","grund":"mangler-rolle"'));
  assert.ok(!s.logs.join('\n').includes('gemini-kald'));
});

test('tjeneste-fejl giver 502', async () => {
  const s = await start({ gemini: falskGemini(async () => { throw new GeminiFejl('tjeneste', 'x'); }) });
  const svar = await post(s.adresse);
  assert.equal(svar.status, 502);
  assert.deepEqual(await svar.json(), { fejl: 'tjeneste' });
});

test('format-fejl giver 422', async () => {
  const s = await start({ gemini: falskGemini(async () => { throw new GeminiFejl('format', 'x'); }) });
  const svar = await post(s.adresse);
  assert.equal(svar.status, 422);
  assert.deepEqual(await svar.json(), { fejl: 'kan-ikke-behandles' });
});

test('nøgle-fejl giver 500', async () => {
  const s = await start({ gemini: falskGemini(async () => { throw new GeminiFejl('noegle', 'x'); }) });
  const svar = await post(s.adresse);
  assert.equal(svar.status, 500);
  assert.deepEqual(await svar.json(), { fejl: 'server-ikke-klar' });
});

test('Googles dagsgrænse giver 503 med fejlkoden kvote', async () => {
  const s = await start({ gemini: falskGemini(async () => { throw new GeminiFejl('kvote', 'x'); }) });
  const svar = await post(s.adresse);
  assert.equal(svar.status, 503);
  assert.deepEqual(await svar.json(), { fejl: 'kvote' });
});

test('medarbejder får tekst, og lyden sendes uændret', async () => {
  const s = await start();
  const krop = Buffer.from([0, 1, 2, 255, 254]);
  const svar = await post(s.adresse, { krop, headers: { 'content-type': 'audio/webm;codecs=opus' } });
  assert.equal(svar.status, 200);
  assert.equal((await svar.json()).tekst, 'Hej');
  assert.deepEqual(s.gemini.modtaget, krop);
  assert.equal(s.gemini.valg.bytes, 5);
  assert.equal(s.gemini.valg.mime, 'audio/webm;codecs=opus');
});

test('tom tekst gives videre og kalder ikke referat', async () => {
  const s = await start({ gemini: falskGemini(async () => ({ tekst: '' })) });
  assert.deepEqual(await (await post(s.adresse)).json(), { tekst: '' });
  assert.equal(s.referat.kald, 0);
  assert.equal(s.pdf.kald, 0);
});

const TID = Date.UTC(2026, 10, 2, 12, 5);
const kodet = (t) => encodeURIComponent(t);

test('svar indeholder titel, referat, pdf og filnavn', async () => {
  const s = await start();
  const svar = await post(s.adresse, { headers: { 'x-titel': kodet('Møde om tag'), 'x-varighed': '252', 'x-optaget': String(TID) } });
  const j = await svar.json();
  assert.equal(svar.status, 200);
  assert.equal(j.tekst, 'Hej');
  assert.equal(j.titel, 'Møde om tag');
  assert.equal(j.referat.opsummering, 'HEMMELIGT-REFERAT');
  assert.equal(Buffer.from(j.pdf, 'base64').toString(), '%PDF-falsk');
  assert.equal(j.filnavn, '2026-11-02 Møde om tag.pdf');
  assert.equal(s.referat.valg.tekst, 'Hej');
  assert.equal(s.referat.valg.varighedSek, 252);
  assert.ok(s.referat.valg.signal instanceof AbortSignal);
  assert.equal(s.pdf.valg.tidspunkt, TID);
  assert.equal(s.pdf.valg.titel, 'Møde om tag');
  assert.equal(s.pdf.valg.varighedSek, 252);
  assert.equal(s.pdf.valg.tekst, 'Hej');
});

test('svar indeholder Word-dokument med samme navn som PDF-filen og samme indhold', async () => {
  const s = await start();
  const svar = await post(s.adresse, { headers: { 'x-titel': kodet('Møde om tag'), 'x-varighed': '252', 'x-optaget': String(TID) } });
  const j = await svar.json();
  assert.equal(Buffer.from(j.docx, 'base64').toString(), 'PK-falsk');
  assert.equal(j.docxFilnavn, '2026-11-02 Møde om tag.docx');
  assert.equal(s.docx.kald, 1);
  assert.deepEqual(s.docx.valg, s.pdf.valg);
});

test('uden en Word-del i opsætningen bruges den rigtige', async () => {
  const s = await start({ docx: false });
  const j = await (await post(s.adresse, { headers: { 'x-titel': kodet('Møde om tag'), 'x-optaget': String(TID) } })).json();
  assert.equal(Buffer.from(j.docx, 'base64').subarray(0, 4).toString('latin1'), 'PK\u0003\u0004');
  assert.equal(j.docxFilnavn, '2026-11-02 Møde om tag.docx');
});

test('fejler Word-dokumentet, sendes referatet uden, og kun koden logges', async () => {
  const s = await start({ docx: falskDocx(() => { throw new RangeError('HEMMELIG-DOCX'); }) });
  const svar = await post(s.adresse, { headers: { 'x-titel': kodet('Møde om tag'), 'x-optaget': String(TID) } });
  const j = await svar.json();
  assert.equal(svar.status, 200);
  assert.equal(Buffer.from(j.pdf, 'base64').toString(), '%PDF-falsk');
  assert.equal(j.filnavn, '2026-11-02 Møde om tag.pdf');
  assert.equal(j.docx, undefined);
  assert.equal(j.docxFilnavn, undefined);
  assert.equal(j.referatMangler, undefined);
  // Appen sender så PDF'en, og mailen skal sige det.
  assert.match(j.html, /vedhæftede PDF\./);
  assert.ok(s.logs.includes(JSON.stringify({ haendelse: 'docx-fejl' })));
  assert.ok(!s.logs.join('\n').includes('HEMMELIG-DOCX'));
});

test('tom titel giver AI-titel', async () => {
  const s = await start();
  const j = await (await post(s.adresse)).json();
  assert.equal(s.referat.valg.titel, '');
  assert.equal(j.titel, 'AI-titel');
});

test('titel med specialtegn', async () => {
  const s = await start();
  const titel = 'Byggenotat E/F Nørrehus 🏗️ "tag" æøå';
  await post(s.adresse, { headers: { 'x-titel': kodet(titel) } });
  assert.equal(s.referat.valg.titel, titel);
});

test('for lang titel afkortes til 120 tegn', async () => {
  const s = await start();
  await post(s.adresse, { headers: { 'x-titel': kodet('å'.repeat(300)) } });
  assert.equal(s.referat.valg.titel.length, 120);
});

test('ugyldig titel og kontroltegn ignoreres', async () => {
  const s = await start();
  await post(s.adresse, { headers: { 'x-titel': '%E0%A4%A' } });
  assert.equal(s.referat.valg.titel, '');
  await post(s.adresse, { headers: { 'x-titel': kodet('a\nb\tc') } });
  assert.equal(s.referat.valg.titel, 'abc');
});

test('varigheden gives til Gemini, så lang lyd kan gå direkte til Flash', async () => {
  const s = await start();
  await post(s.adresse, { headers: { 'x-varighed': '252' } });
  assert.equal(s.gemini.valg.varighedSek, 252);
  // En uploadet fil kan være længere end en time. Til modelvalget tæller den stadig som lang.
  await post(s.adresse, { headers: { 'x-varighed': '5400' } });
  assert.equal(s.gemini.valg.varighedSek, 5400);
  // Op til 4 timer kommer varigheden også med i referat, PDF og Word.
  assert.equal(s.referat.valg.varighedSek, 5400);
  for (const v of [undefined, '', 'abc', '-5']) {
    await post(s.adresse, { headers: { 'x-varighed': v } });
    assert.equal(s.gemini.valg.varighedSek, null, String(v));
  }
});

const LYDFORMATER = [
  'audio/mp4', 'audio/webm', 'audio/webm;codecs=opus', 'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/wave',
  'audio/ogg', 'audio/ogg; codecs=opus', 'audio/aac', 'audio/flac', 'audio/x-flac', 'audio/x-m4a', 'audio/m4a',
];
for (const format of LYDFORMATER) {
  test(`uploadet lyd godtages og sendes uændret: ${format}`, async () => {
    const s = await start();
    const krop = Buffer.from([0x49, 0x44, 0x33, 0, 255]);
    const svar = await post(s.adresse, { krop, headers: { 'content-type': format } });
    assert.equal(svar.status, 200);
    assert.deepEqual(s.gemini.modtaget, krop);
    assert.equal(s.gemini.valg.mime, format);
  });
}

for (const format of ['video/mp4', 'audio/x-ms-wma', 'application/octet-stream', 'audio/']) {
  test(`andet end lyd afvises: ${format}`, async () => {
    const s = await start();
    assert.equal((await post(s.adresse, { headers: { 'content-type': format } })).status, 415);
    assert.equal(s.gemini.kald, 0);
  });
}

for (const v of ['abc', '-5', '']) {
  test(`ugyldig varighed ignoreres: "${v}"`, async () => {
    const s = await start();
    await post(s.adresse, { headers: { 'x-varighed': v } });
    assert.equal(s.referat.valg.varighedSek, null);
  });
}

test('en varighed over 4 timer ignoreres i referatet', async () => {
  const s = await start();
  await postReferat(s.adresse, { tekster: ['a'], varighedSek: 15000 });
  assert.equal(s.referat.valg.varighedSek, null);
});

test('ugyldigt tidspunkt giver nu', async () => {
  const s = await start();
  const foer = Date.now();
  await post(s.adresse, { headers: { 'x-optaget': 'vrøvl' } });
  assert.ok(s.pdf.valg.tidspunkt >= foer && s.pdf.valg.tidspunkt <= Date.now());
});

// Transskriptionen er betalt. Fejler referat eller PDF bagefter, får appen teksten, så kun referatet laves igen.
for (const [navn, fejl] of [
  ['tjeneste', new GeminiFejl('tjeneste', 'x')],
  ['kvote', new GeminiFejl('kvote', 'x')],
  ['nøgle', new GeminiFejl('noegle', 'x')],
  ['uventet', new Error('x')],
]) {
  test(`referat-fejl (${navn}) efter transskription giver teksten med referatMangler og ingen PDF`, async () => {
    const s = await start({ referat: falskReferat(async () => { throw fejl; }) });
    const svar = await post(s.adresse, { headers: { 'x-referat-mangler': '1' } });
    assert.equal(svar.status, 200);
    assert.deepEqual(await svar.json(), { tekst: 'Hej', referatMangler: true });
    assert.equal(s.gemini.kald, 1);
    assert.equal(s.pdf.kald, 0);
    assert.ok(s.logs.some((l) => JSON.parse(l).haendelse === 'gemini-fejl' && JSON.parse(l).trin === 'referat'), s.logs.join());
  });
}

test('PDF-fejl efter transskription giver teksten med referatMangler', async () => {
  const pdf = falskPdf();
  pdf.lavPdf = async () => { throw new Error('pdf'); };
  const s = await start({ pdf });
  const svar = await post(s.adresse, { headers: { 'x-referat-mangler': '1' } });
  assert.equal(svar.status, 200);
  assert.deepEqual(await svar.json(), { tekst: 'Hej', referatMangler: true });
  assert.ok(s.logs.some((l) => JSON.parse(l).trin === 'pdf'), s.logs.join());
});

// En time og et kvarter ad gangen er grænsen hos Gemini. Over 2½ time afvises filen, før lyden læses.
test('x-varighed over 9000 s giver 413 for-lang, før lyden læses', async () => {
  const s = await start();
  const svar = await post(s.adresse, { headers: { 'x-varighed': '9001' } });
  assert.equal(svar.status, 413);
  assert.deepEqual(await svar.json(), { fejl: 'for-lang' });
  assert.equal(s.gemini.kald, 0);
  assert.deepEqual(s.laest, [false]);
  assert.equal((await post(s.adresse, { headers: { 'x-varighed': '9000' } })).status, 200);
});

test('for lang afvises først efter adgangstjekket', async () => {
  const s = await start({ tjekAdgang: async () => ({ ok: false, status: 401, grund: 'x' }) });
  assert.equal((await post(s.adresse, { headers: { 'x-varighed': '20000' } })).status, 401);
});

test('anden sti giver 404', async () => {
  const s = await start();
  assert.equal((await post(s.adresse, { sti: '/andet' })).status, 404);
  assert.equal(s.gemini.kald, 0);
});

test('GET giver 405', async () => {
  const s = await start();
  assert.equal((await fetch(`${s.adresse}/transskriber`)).status, 405);
  assert.equal(s.gemini.kald, 0);
});

test('x-type sendes til referatet, ukendt bliver automatisk', async () => {
  const s = await start();
  await post(s.adresse, { headers: { 'x-type': 'byggenotat' } });
  assert.equal(s.referat.valg.type, 'byggenotat');
  await post(s.adresse, { headers: { 'x-type': 'ond' } });
  assert.equal(s.referat.valg.type, 'automatisk');
  await post(s.adresse);
  assert.equal(s.referat.valg.type, 'automatisk');
});

test('svaret har type, emne og html', async () => {
  const s = await start();
  const j = await (await post(s.adresse, { headers: { 'x-titel': kodet('Møde om tag'), 'x-optaget': String(TID) } })).json();
  assert.equal(j.type, 'moede');
  assert.equal(j.emne, 'Møde: Møde om tag – 2. nov. 2026');
  assert.ok(j.html.includes('HEMMELIGT-REFERAT'));
});

// Kun tekst og ét referat af flere dele

function postReferat(adresse, krop, { headers = {} } = {}) {
  const tekst = typeof krop === 'string' ? krop : JSON.stringify(krop);
  return fetch(`${adresse}/referat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer x', ...headers },
    body: tekst,
  });
}

test('x-kun-tekst giver kun teksten og intet referat', async () => {
  const s = await start();
  const j = await (await post(s.adresse, { headers: { 'x-kun-tekst': '1' } })).json();
  assert.deepEqual(j, { tekst: 'Hej' });
  assert.equal(s.referat.kald, 0);
  assert.equal(s.pdf.kald, 0);
});

test('/referat kræver adgang, før kroppen læses', async () => {
  const s = await start({ tjekAdgang: async () => ({ ok: false, status: 401, grund: 'x' }) });
  const svar = await postReferat(s.adresse, { tekster: ['a'] });
  assert.equal(svar.status, 401);
  assert.deepEqual(s.laest, [false]);
  assert.equal(s.referat.kald, 0);
});

test('/referat samler teksterne med markøren og laver ét referat', async () => {
  const s = await start();
  const svar = await postReferat(s.adresse, { tekster: [' Første del. ', 'Anden del.'], titel: 'Møde om tag', type: 'moede', varighedSek: 600, optaget: TID });
  const j = await svar.json();
  assert.equal(svar.status, 200);
  assert.equal(j.tekst, 'Første del.\n\n[Optagelsen blev afbrudt her]\n\nAnden del.');
  assert.equal(s.referat.kald, 1);
  assert.equal(s.referat.valg.tekst, j.tekst);
  assert.equal(s.referat.valg.titel, 'Møde om tag');
  assert.equal(s.referat.valg.type, 'moede');
  assert.equal(s.referat.valg.varighedSek, 600);
  assert.equal(s.pdf.valg.tidspunkt, TID);
  assert.equal(s.pdf.valg.tekst, j.tekst);
  assert.equal(j.emne, 'Møde: Møde om tag – 2. nov. 2026');
  assert.equal(Buffer.from(j.pdf, 'base64').toString(), '%PDF-falsk');
  assert.equal(j.filnavn, '2026-11-02 Møde om tag.pdf');
  assert.equal(Buffer.from(j.docx, 'base64').toString(), 'PK-falsk');
  assert.equal(j.docxFilnavn, '2026-11-02 Møde om tag.docx');
  assert.equal(s.docx.valg.tekst, j.tekst);
});

test('/referat sendes uden Word-dokument, hvis det fejler', async () => {
  const s = await start({ docx: falskDocx(() => { throw new Error('x'); }) });
  const svar = await postReferat(s.adresse, { tekster: ['a', 'b'], titel: 'Tag', optaget: TID });
  const j = await svar.json();
  assert.equal(svar.status, 200);
  assert.ok(j.pdf);
  assert.equal(j.docx, undefined);
  assert.ok(s.logs.includes(JSON.stringify({ haendelse: 'docx-fejl' })));
});

test('/referat springer tomme tekster over, og kun tomme giver tom tekst', async () => {
  const s = await start();
  const j = await (await postReferat(s.adresse, { tekster: ['', '  ', 'Kun denne.'] })).json();
  assert.equal(j.tekst, 'Kun denne.');
  const tom = await (await postReferat(s.adresse, { tekster: ['', ' '] })).json();
  assert.deepEqual(tom, { tekst: '' });
  assert.equal(s.referat.kald, 1);
});

test('/referat afviser forkert format, for stor krop og mere end 20 tekster', async () => {
  const s = await start();
  assert.equal((await postReferat(s.adresse, { tekster: ['a'] }, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await postReferat(s.adresse, 'ikke json')).status, 400);
  assert.equal((await postReferat(s.adresse, { tekster: 'a' })).status, 400);
  assert.equal((await postReferat(s.adresse, { tekster: [] })).status, 400);
  assert.equal((await postReferat(s.adresse, { tekster: [1, 2] })).status, 400);
  assert.equal((await postReferat(s.adresse, { tekster: Array(21).fill('a') })).status, 400);
  assert.equal((await postReferat(s.adresse, { tekster: ['x'.repeat(3 * 1024 * 1024)] })).status, 413);
  assert.equal(s.referat.kald, 0);
});

test('/referat renser titlen og ignorerer ukendt type', async () => {
  const s = await start();
  await postReferat(s.adresse, { tekster: ['a'], titel: `a\nb${'å'.repeat(300)}`, type: 'ond' });
  assert.equal(s.referat.valg.titel.length, 120);
  assert.ok(!s.referat.valg.titel.includes('\n'));
  assert.equal(s.referat.valg.type, 'automatisk');
});

test('CORS tillader x-kun-tekst', async () => {
  const s = await start();
  const svar = await fetch(`${s.adresse}/referat`, { method: 'OPTIONS', headers: { origin: OPRINDELSE, 'access-control-request-method': 'POST' } });
  assert.equal(svar.status, 204);
  assert.ok(svar.headers.get('access-control-allow-headers').includes('x-kun-tekst'));
});

test('logs indeholder ingen tekst fra /referat', async () => {
  const s = await start();
  await postReferat(s.adresse, { tekster: ['HEMMELIG-DELTEKST'], titel: 'HEMMELIG-TITEL' });
  const alt = s.logs.join('\n');
  assert.ok(!alt.includes('HEMMELIG-DELTEKST'));
  assert.ok(!alt.includes('HEMMELIG-TITEL'));
  assert.ok(alt.includes('referat-kald'));
});

test('en ældre app uden x-referat-mangler får den gamle fejl, når referatet fejler', async () => {
  const s = await start({ referat: falskReferat(async () => { throw new GeminiFejl('tjeneste', 'x'); }) });
  const svar = await post(s.adresse);
  assert.equal(svar.status, 502);
  assert.deepEqual(await svar.json(), { fejl: 'tjeneste' });
});

test('x-referat-mangler er tilladt i CORS', async () => {
  const s = await start();
  const svar = await fetch(`${s.adresse}/transskriber`, { method: 'OPTIONS', headers: { origin: OPRINDELSE, 'access-control-request-method': 'POST' } });
  assert.match(svar.headers.get('access-control-allow-headers') || '', /x-referat-mangler/);
});

// Tidspunkter fra Flash: kun til at dele bilaget op

const MED_TIDER = '[00:00] Taget er utæt.\n[04:26] Facaden mangler fuger.';
const medTiderGemini = (tekst = MED_TIDER) => falskGemini(async () => ({ tekst }));

test('svarets tekst og referatets kilde er uden tidsmarkører', async () => {
  const s = await start({ gemini: medTiderGemini() });
  const j = await (await post(s.adresse, { headers: { 'x-varighed': '300' } })).json();
  assert.equal(j.tekst, 'Taget er utæt.\nFacaden mangler fuger.');
  assert.equal(s.referat.valg.tekst, 'Taget er utæt.\nFacaden mangler fuger.');
  assert.equal(s.pdf.valg.tekst, 'Taget er utæt.\nFacaden mangler fuger.');
});

test('x-kun-tekst giver teksten uden tidsmarkører', async () => {
  const s = await start({ gemini: medTiderGemini() });
  const j = await (await post(s.adresse, { headers: { 'x-kun-tekst': '1', 'x-varighed': '300' } })).json();
  assert.deepEqual(j, { tekst: 'Taget er utæt.\nFacaden mangler fuger.' });
});

test('referatet får afsnittene med tider rettet efter varigheden', async () => {
  const s = await start({ gemini: medTiderGemini('[00:00] a b c d\n[04:00] e f g h') });
  await post(s.adresse, { headers: { 'x-varighed': '600' } });
  // Flashs slut anslås til 2 × 240 = 480 s. Optagelsen er 600 s, så 04:00 bliver 05:00.
  assert.deepEqual(s.referat.valg.afsnit, [{ sek: 0, tekst: 'a b c d' }, { sek: 300, tekst: 'e f g h' }]);
});

test('en uploadet fil over en time rettes også efter sin varighed', async () => {
  const s = await start({ gemini: medTiderGemini('[00:00] a b c d\n[30:00] e f g h') });
  await post(s.adresse, { headers: { 'x-varighed': '4000' } });
  assert.equal(s.referat.valg.afsnit[1].sek, 2000);
});

test('PDF og Word får bilaget med emnerne, og appen får referatet uden emner', async () => {
  const referat = falskReferat(async () => ({ ...REFERAT, emner: [{ fra: 0, undertitel: 'Tag' }, { fra: 1, undertitel: 'Facade' }] }));
  const s = await start({ gemini: medTiderGemini(), referat });
  // Uden varighed bruges Flashs tider uændret.
  const j = await (await post(s.adresse)).json();
  const bilag = [{ sek: 0, undertitel: 'Tag', afsnit: ['Taget er utæt.'] }, { sek: 266, undertitel: 'Facade', afsnit: ['Facaden mangler fuger.'] }];
  assert.deepEqual(s.pdf.valg.bilag, bilag);
  assert.deepEqual(s.docx.valg.bilag, bilag);
  assert.ok(!('emner' in s.pdf.valg.referat));
  assert.ok(!('emner' in j.referat));
});

test('kort optagelse uden emner: hvert afsnit med sin tid', async () => {
  const s = await start({ gemini: medTiderGemini() });
  await post(s.adresse);
  assert.deepEqual(s.pdf.valg.bilag, [{ sek: 0, afsnit: ['Taget er utæt.'] }, { sek: 266, afsnit: ['Facaden mangler fuger.'] }]);
});

test('uden tidspunkter (Transcribe) er der intet opdelt bilag', async () => {
  const s = await start();
  await post(s.adresse, { headers: { 'x-varighed': '300' } });
  assert.equal(s.pdf.valg.bilag, null);
  assert.equal(s.pdf.valg.tekst, 'Hej');
});

test('flere dele via /referat har intet opdelt bilag', async () => {
  const s = await start();
  const svar = await postReferat(s.adresse, { tekster: ['Del et.', 'Del to.'] });
  assert.equal(svar.status, 200);
  assert.equal(s.pdf.valg.bilag, null);
  assert.equal(s.referat.valg.afsnit, undefined);
});

// En samtale, hvor Flash kun skrev [00:00]: afsnittet deles, så emnerne kan få tider.

const SAMTALE = Array.from({ length: 120 }, (_, i) => `Replik nummer ${i + 1} handler om pladsen ved vinduet.`).join(' ');

test('ét langt afsnit med kun [00:00] deles til referatet, men appens tekst er uændret', async () => {
  const s = await start({ gemini: medTiderGemini(`[00:00] ${SAMTALE}`) });
  const j = await (await post(s.adresse, { headers: { 'x-varighed': '600' } })).json();
  assert.equal(j.tekst, SAMTALE);
  assert.equal(s.referat.valg.tekst, SAMTALE);
  const afsnit = s.referat.valg.afsnit;
  assert.ok(afsnit.length >= 10, `kun ${afsnit.length} afsnit`);
  assert.equal(afsnit.map((a) => a.tekst).join(' '), SAMTALE);
  assert.ok(afsnit.at(-1).sek > 500);
});

test('loggen viser antal afsnit fra Flash og efter deling, aldrig tekst', async () => {
  const s = await start({ gemini: medTiderGemini(`[00:00] ${SAMTALE}`) });
  await post(s.adresse, { headers: { 'x-varighed': '600' } });
  const linje = s.logs.map((l) => JSON.parse(l)).find((l) => l.haendelse === 'afsnit');
  assert.ok(linje, s.logs.join());
  assert.equal(linje.fraFlash, 1);
  assert.ok(linje.efterDeling >= 10);
  assert.deepEqual(Object.keys(linje).sort(), ['efterDeling', 'fraFlash', 'haendelse']);
  assert.ok(!s.logs.join('\n').includes('Replik'));
});

test('uden tidspunkter logges ingen afsnit', async () => {
  const s = await start();
  await post(s.adresse, { headers: { 'x-varighed': '300' } });
  assert.ok(!s.logs.some((l) => JSON.parse(l).haendelse === 'afsnit'));
});

test('bilaget til PDF og Word får flere emner, når Flash kun skrev [00:00]', async () => {
  const referat = falskReferat(async ({ afsnit }) => ({
    ...REFERAT, emner: [{ fra: 0, undertitel: 'Start' }, { fra: Math.floor(afsnit.length / 2), undertitel: 'Midt' }],
  }));
  const s = await start({ gemini: medTiderGemini(`[00:00] ${SAMTALE}`), referat });
  await post(s.adresse, { headers: { 'x-varighed': '600' } });
  assert.equal(s.pdf.valg.bilag.length, 2);
  assert.ok(s.pdf.valg.bilag[1].sek > 200, `fik ${s.pdf.valg.bilag[1].sek}`);
});

test('dele af en afbrudt optagelse (x-kun-tekst) logger ingen deling', async () => {
  const s = await start({ gemini: medTiderGemini(`[00:00] ${SAMTALE}`) });
  const j = await (await post(s.adresse, { headers: { 'x-kun-tekst': '1', 'x-varighed': '600' } })).json();
  assert.deepEqual(j, { tekst: SAMTALE });
  assert.ok(!s.logs.some((l) => JSON.parse(l).haendelse === 'afsnit'));
});

// Lange optagelser: bidder med tider og ét referat af alle dele

test('x-afsnit sammen med x-kun-tekst giver afsnittene med tider rettet efter bidens længde', async () => {
  const s = await start({ gemini: medTiderGemini('[00:00] a b c d\n[04:00] e f g h') });
  const j = await (await post(s.adresse, { headers: { 'x-kun-tekst': '1', 'x-afsnit': '1', 'x-varighed': '600' } })).json();
  assert.deepEqual(j, { tekst: 'a b c d\ne f g h', afsnit: [{ sek: 0, tekst: 'a b c d' }, { sek: 300, tekst: 'e f g h' }] });
  assert.equal(s.referat.kald, 0);
});

test('x-afsnit uden tider giver ét afsnit uden tid', async () => {
  const s = await start();
  const j = await (await post(s.adresse, { headers: { 'x-kun-tekst': '1', 'x-afsnit': '1' } })).json();
  assert.deepEqual(j, { tekst: 'Hej', afsnit: [{ sek: null, tekst: 'Hej' }] });
});

test('CORS tillader x-afsnit', async () => {
  const s = await start();
  const svar = await fetch(`${s.adresse}/transskriber`, { method: 'OPTIONS', headers: { origin: OPRINDELSE, 'access-control-request-method': 'POST' } });
  assert.ok(svar.headers.get('access-control-allow-headers').includes('x-afsnit'));
});

test('lyd, som Googles filter blokerer, giver 422 blokeret', async () => {
  const blokeret = new GeminiFejl('format', 'blokeret', { status: 400, googleKode: 'content_blocked', hvor: 'interactions' });
  const s = await start({ gemini: falskGemini(async () => { throw blokeret; }) });
  const svar = await post(s.adresse, { headers: { 'x-kun-tekst': '1' } });
  assert.equal(svar.status, 422);
  assert.deepEqual(await svar.json(), { fejl: 'blokeret' });
});

test('Googles nye kode safety for filteret giver også 422 blokeret', async () => {
  const blokeret = new GeminiFejl('format', 'blokeret', { status: 400, googleKode: 'safety', hvor: 'interactions' });
  const s = await start({ gemini: falskGemini(async () => { throw blokeret; }) });
  const svar = await post(s.adresse, { headers: { 'x-kun-tekst': '1' } });
  assert.equal(svar.status, 422);
  assert.deepEqual(await svar.json(), { fejl: 'blokeret' });
});

test('andre formatfejl giver stadig 422 kan-ikke-behandles', async () => {
  const s = await start({ gemini: falskGemini(async () => { throw new GeminiFejl('format', 'x', { status: 400 }); }) });
  assert.deepEqual(await (await post(s.adresse)).json(), { fejl: 'kan-ikke-behandles' });
});

const BIDDELE = [
  { filnavn: 'Møde_del1.m4a', varighedSek: 3600, bidder: [
    { startSek: 0, overlapSek: 0, varighedSek: 1800, tekst: 'Første bid.', afsnit: [{ sek: 0, tekst: 'Første bid.' }] },
    { startSek: 1770, overlapSek: 30, varighedSek: 1830, tekst: 'Anden bid.', afsnit: [{ sek: 60, tekst: 'Anden bid.' }] },
  ] },
  { filnavn: 'Møde_del2.m4a', varighedSek: 600, bidder: [
    { startSek: 0, overlapSek: 0, varighedSek: 600, tekst: 'Anden fil.', afsnit: [{ sek: 10, tekst: 'Anden fil.' }] },
  ] },
];

test('/referat med dele laver ét referat med én tidslinje og bilag med overskrifter', async () => {
  const s = await start();
  const svar = await postReferat(s.adresse, { dele: BIDDELE, titel: 'Langt møde', varighedSek: 4200, optaget: TID });
  const j = await svar.json();
  assert.equal(svar.status, 200);
  assert.equal(j.tekst, 'Første bid.\nAnden bid.\nAnden fil.');
  assert.equal(s.referat.kald, 1);
  assert.deepEqual(s.referat.valg.afsnit.map((a) => a.sek), [0, 1830, 3610]);
  assert.equal(s.referat.valg.varighedSek, 4200);
  assert.equal(s.referat.valg.timeoutMs, 150000);
  assert.deepEqual(s.pdf.valg.bilag.map((g) => g.overskrift ?? null), ['Del 1: Møde_del1.m4a', null, 'Del 2: Møde_del2.m4a']);
  assert.equal(s.pdf.valg.varighedSek, 4200);
});

test('/referat med en bid, der mangler, laver referatet af resten og nævner det i mailen', async () => {
  const s = await start();
  const dele = [{ bidder: [
    { startSek: 0, overlapSek: 0, varighedSek: 1800, tekst: 'Før.', afsnit: [{ sek: 0, tekst: 'Før.' }] },
    { startSek: 1770, overlapSek: 30, varighedSek: 600, tekst: '', mangler: true },
  ] }];
  const j = await (await postReferat(s.adresse, { dele })).json();
  assert.equal(j.tekst, 'Før.\n[Dette afsnit (29:30-39:30) kunne ikke transskriberes]');
  assert.match(j.html, /Dette afsnit kunne ikke transskriberes: 29:30-39:30\. Se bilaget\./);
  assert.equal(j.huller, 1, 'appen får at vide, at et stykke mangler');
  assert.deepEqual(j.mangler, ['29:30-39:30'], 'og hvilket tidsrum');
  assert.deepEqual(s.pdf.valg.mangler, ['29:30-39:30'], 'PDF og Word nævner det ved referatet');
  assert.equal(s.referat.valg.tekst, 'Før.\n[Dette afsnit kunne ikke transskriberes]', 'referatet og talkontrollen får ingen tal fra hullet');
  const bilagTekst = s.pdf.valg.bilag ? s.pdf.valg.bilag.flatMap((g) => g.afsnit).join(' ') : s.pdf.valg.tekst;
  assert.match(bilagTekst, /\[Dette afsnit \(29:30-39:30\) kunne ikke transskriberes\]/, 'bilaget viser tidsrummet');
});

test('/referat: en tom bid fra en ældre app markeres også som hul', async () => {
  const s = await start();
  const dele = [{ bidder: [
    { startSek: 0, overlapSek: 0, varighedSek: 1800, tekst: 'Før.', afsnit: [{ sek: 0, tekst: 'Før.' }] },
    { startSek: 1770, overlapSek: 30, varighedSek: 1800, tekst: '' },
  ] }];
  const j = await (await postReferat(s.adresse, { dele })).json();
  assert.equal(j.huller, 1);
  assert.deepEqual(j.mangler, ['29:30-59:30']);
});

test('/referat med kun manglende bidder giver tom tekst og intet referat', async () => {
  const s = await start();
  const dele = [{ bidder: [{ startSek: 0, overlapSek: 0, varighedSek: 600, tekst: '', mangler: true }] }];
  assert.deepEqual(await (await postReferat(s.adresse, { dele })).json(), { tekst: '' });
  assert.equal(s.referat.kald, 0);
});

test('/referat: overskrift og tider står ved den rigtige fil, når et langt afsnit i en tidligere fil deles', async () => {
  // Fil 1 er ét langt afsnit på 10 min. uden tider (som fra Transcribe), så bilaget deler det i flere stykker.
  const langTekst = Array.from({ length: 120 }, (_, i) => `Fil et sætning ${i + 1}.`).join(' ');
  const dele = [
    { filnavn: 'a.m4a', varighedSek: 600, bidder: [{ startSek: 0, overlapSek: 0, varighedSek: 600, tekst: langTekst }] },
    { filnavn: 'b.m4a', varighedSek: 1200, bidder: [
      { startSek: 0, overlapSek: 0, varighedSek: 600, tekst: '', mangler: true },
      { startSek: 570, overlapSek: 30, varighedSek: 630, tekst: 'Fil to slut.', afsnit: [{ sek: 0, tekst: 'Fil to slut.' }] },
    ] },
    { filnavn: 'c.m4a', varighedSek: 600, bidder: [
      { startSek: 0, overlapSek: 0, varighedSek: 300, tekst: 'Fil tre.', afsnit: [{ sek: 5, tekst: 'Fil tre.' }] },
      { startSek: 270, overlapSek: 30, varighedSek: 330, tekst: '', mangler: true },
    ] },
  ];
  const s = await start();
  const j = await (await postReferat(s.adresse, { dele, varighedSek: 2400 })).json();
  assert.deepEqual(j.mangler, ['10:00-20:00', '34:30-40:00']);

  const bilag = s.pdf.valg.bilag;
  assert.ok(bilag.length > 3, 'fil 1 er delt i flere stykker');
  assert.deepEqual(bilag.filter((g) => g.overskrift).map((g) => g.overskrift), ['Del 1: a.m4a', 'Del 2: b.m4a', 'Del 3: c.m4a']);
  // Afsnittene under hver overskrift, til den næste.
  const filer = [];
  for (const g of bilag) {
    if (g.overskrift) filer.push({ overskrift: g.overskrift, grupper: [] });
    filer.at(-1).grupper.push(g);
  }
  const tekst = (f) => f.grupper.flatMap((g) => g.afsnit).join(' ');
  assert.match(tekst(filer[0]), /^Fil et sætning 1\. .*Fil et sætning 120\.$/);
  assert.doesNotMatch(tekst(filer[0]), /Fil to|Fil tre|kunne ikke/);
  assert.equal(tekst(filer[1]), '[Dette afsnit (10:00-20:00) kunne ikke transskriberes] Fil to slut.');
  assert.equal(tekst(filer[2]), 'Fil tre. [Dette afsnit (34:30-40:00) kunne ikke transskriberes]');
  // Tiden inden for filen: aldrig negativ og aldrig over filens længde.
  filer.forEach((f, n) => {
    assert.equal(f.grupper[0].visSek, n === 2 ? 5 : 0, `${f.overskrift} starter ved filens start`);
    for (const g of f.grupper) assert.ok(g.visSek >= 0 && g.visSek <= dele[n].varighedSek, `${f.overskrift}: visSek ${g.visSek}`);
  });
  assert.deepEqual(s.docx.valg.bilag, bilag);
});

test('/referat afviser mere end 200 bidder og ugyldige dele', async () => {
  const s = await start();
  const b = { startSek: 0, overlapSek: 0, varighedSek: 60, tekst: 'a' };
  assert.equal((await postReferat(s.adresse, { dele: [{ bidder: Array(201).fill(b) }] })).status, 400);
  assert.equal((await postReferat(s.adresse, { dele: [{ bidder: [{ ...b, startSek: -1 }] }] })).status, 400);
  assert.equal((await postReferat(s.adresse, { dele: [{ bidder: [{ ...b, tekst: 7 }] }] })).status, 400);
  assert.equal((await postReferat(s.adresse, { dele: [{ bidder: [{ ...b, afsnit: [{ sek: 'x', tekst: 'a' }] }] }] })).status, 400);
  assert.equal((await postReferat(s.adresse, { dele: [] })).status, 400);
  assert.equal(s.referat.kald, 0);
});

test('en varighed på 3 timer kommer med i referat, PDF og Word', async () => {
  const s = await start();
  await post(s.adresse, { headers: { 'x-varighed': '5400' } });
  assert.equal(s.referat.valg.varighedSek, 5400);
  await postReferat(s.adresse, { tekster: ['a'], varighedSek: 10800 });
  assert.equal(s.pdf.valg.varighedSek, 10800);
});

test('x-smaabidder fortæller Gemini-delen, at appen kan dele en blokeret bid', async () => {
  const s = await start();
  await post(s.adresse, { headers: { 'x-kun-tekst': '1', 'x-afsnit': '1', 'x-smaabidder': '1', 'x-varighed': '1800' } });
  assert.equal(s.gemini.valg.smaabidder, true);
  await post(s.adresse, { headers: { 'x-kun-tekst': '1', 'x-afsnit': '1', 'x-varighed': '1800' } });
  assert.equal(s.gemini.valg.smaabidder, false);
  const svar = await fetch(`${s.adresse}/transskriber`, { method: 'OPTIONS', headers: { origin: OPRINDELSE, 'access-control-request-method': 'POST' } });
  assert.ok(svar.headers.get('access-control-allow-headers').includes('x-smaabidder'));
  await post(s.adresse, { headers: { 'x-varighed': '1800' } });
  assert.equal(s.gemini.valg.smaabidder, false);
});

test('x-reserve beder om Transcribe først og er tilladt i CORS', async () => {
  const s = await start();
  await post(s.adresse, { headers: { 'x-kun-tekst': '1', 'x-reserve': '1', 'x-varighed': '300' } });
  assert.equal(s.gemini.valg.reserve, true);
  await post(s.adresse, { headers: { 'x-kun-tekst': '1', 'x-varighed': '300' } });
  assert.equal(s.gemini.valg.reserve, false);
  const svar = await fetch(`${s.adresse}/transskriber`, { method: 'OPTIONS', headers: { origin: OPRINDELSE, 'access-control-request-method': 'POST' } });
  assert.ok(svar.headers.get('access-control-allow-headers').includes('x-reserve'));
});

test('/referat tager imod 60 bidder (4 timer, hvor alt er blokeret ned til 5-min.-bidder)', async () => {
  const s = await start();
  const b = { startSek: 0, overlapSek: 0, varighedSek: 300, tekst: 'a' };
  assert.equal((await postReferat(s.adresse, { dele: [{ bidder: Array(60).fill(b) }] })).status, 200);
});

// Job: telefonen mistede forbindelsen midt i en lang forespørgsel (fejlen 17. dec. 2026: skærmen låste efter ca. 48 s,
// serveren stoppede, og transskriptionen var betalt tre gange). Med x-job gør serveren arbejdet færdigt og gemmer svaret
// kort i hukommelsen, så telefonen kan hente det med GET /job/<id>.

const JOB = '0f8fad5b-d9cb-469f-a165-70867728950e';
const JOB2 = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

/** Gemini, der venter, til testen slipper den. */
function ventendeGemini(tekst = 'Hej fra mødet') {
  let slip;
  const port = new Promise((ok) => { slip = ok; });
  const g = falskGemini(async () => { await port; return { tekst }; });
  g.slip = () => slip();
  return g;
}

const hentJob = (adresse, id = JOB, headers = {}) => fetch(`${adresse}/job/${id}`, { headers: { authorization: 'Bearer x', ...headers } });
const vent = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function indtil(betingelse) {
  for (let i = 0; i < 200 && !betingelse(); i++) await vent(5);
  assert.ok(betingelse());
}

test('job: forbindelsen lukkes midt i forespørgslen, men serveren gør arbejdet færdigt, og svaret kan hentes én gang betalt', async () => {
  const gemini = ventendeGemini();
  const s = await start({ gemini, job: { ventMs: 2000 } });
  const ctrl = new AbortController();
  // Telefonen går i dvale: forbindelsen lukkes, før Gemini svarer.
  const lukket = fetch(`${s.adresse}/transskriber`, {
    method: 'POST', headers: { 'content-type': 'audio/mp4', authorization: 'Bearer x', 'x-job': JOB2 }, body: Buffer.from('lyd'), signal: ctrl.signal,
  }).catch(() => 'lukket');
  await indtil(() => s.gemini.kald === 1);
  ctrl.abort();
  assert.equal(await lukket, 'lukket');
  await vent(20);
  gemini.slip();
  const svar = await hentJob(s.adresse, JOB2);
  assert.equal(svar.status, 200);
  const j = await svar.json();
  assert.equal(j.tekst, 'Hej fra mødet');
  assert.equal(j.referat.opsummering, 'HEMMELIGT-REFERAT');
  assert.ok(j.docx);
  assert.equal(s.gemini.kald, 1, 'ingen ny transskription');
  // Kan hentes igen (svaret kan også gå tabt på vejen), uden nyt kald.
  assert.equal((await hentJob(s.adresse, JOB2)).status, 200);
  assert.equal(s.gemini.kald, 1);
  assert.equal(s.referat.kald, 1);
  assert.ok(s.logs.some((l) => l.includes('"haendelse":"job-fortsat"')), s.logs.join('\n'));
});

test('job: mens arbejdet kører, venter GET højst ventMs og svarer 202', async () => {
  const gemini = ventendeGemini();
  const s = await start({ gemini, job: { ventMs: 50 } });
  const igang = post(s.adresse, { headers: { 'x-job': JOB } });
  await indtil(() => s.gemini.kald === 1);
  const foer = Date.now();
  const svar = await hentJob(s.adresse);
  assert.equal(svar.status, 202);
  assert.deepEqual(await svar.json(), { status: 'koerer' });
  assert.ok(Date.now() - foer >= 40);
  // Bliver jobbet færdigt under ventetiden, kommer svaret straks.
  const s2 = await start({ gemini: ventendeGemini(), job: { ventMs: 5000 } });
  const igang2 = post(s2.adresse, { headers: { 'x-job': JOB } });
  await indtil(() => s2.gemini.kald === 1);
  const hentet = hentJob(s2.adresse);
  await vent(30);
  s2.gemini.slip();
  assert.equal((await hentet).status, 200);
  assert.equal((await igang2).status, 200);
  gemini.slip();
  assert.equal((await igang).status, 200);
});

test('job: ukendt job giver 404 uden kald, og GET kræver adgang først', async () => {
  const s = await start();
  const svar = await hentJob(s.adresse);
  assert.equal(svar.status, 404);
  assert.deepEqual(await svar.json(), { fejl: 'ukendt-job' });
  const uden = await start({ tjekAdgang: async () => ({ ok: false, status: 401, grund: 'udloebet' }) });
  assert.equal((await hentJob(uden.adresse)).status, 401);
  assert.equal(s.gemini.kald + uden.gemini.kald, 0);
  // Et ugyldigt id slås aldrig op.
  assert.equal((await hentJob(s.adresse, '..%2F..%2Fx')).status, 404);
});

test('job: kun brugeren, der startede jobbet, kan hente det', async () => {
  let bruger = 'tenant:anna';
  const s = await start({ tjekAdgang: async () => ({ ok: true, bruger }), job: { ventMs: 10 } });
  assert.equal((await post(s.adresse, { headers: { 'x-job': JOB } })).status, 200);
  bruger = 'tenant:bo';
  assert.equal((await hentJob(s.adresse)).status, 404);
  bruger = 'tenant:anna';
  assert.equal((await hentJob(s.adresse)).status, 200);
});

test('job: svaret slettes fra hukommelsen efter gemMs', async () => {
  const s = await start({ job: { gemMs: 30 } });
  assert.equal((await post(s.adresse, { headers: { 'x-job': JOB } })).status, 200);
  assert.equal((await hentJob(s.adresse)).status, 200);
  await vent(80);
  assert.equal((await hentJob(s.adresse)).status, 404);
});

test('job: samme job sendt igen starter ikke forfra', async () => {
  const s = await start();
  const a = await (await post(s.adresse, { headers: { 'x-job': JOB } })).json();
  const b = await (await post(s.adresse, { headers: { 'x-job': JOB } })).json();
  assert.equal(s.gemini.kald, 1);
  assert.deepEqual(a, b);
});

test('job: en fejl gemmes også, så GET giver samme fejl som POST', async () => {
  const s = await start({ gemini: falskGemini(async () => { throw new GeminiFejl('format', 'x'); }) });
  assert.equal((await post(s.adresse, { headers: { 'x-job': JOB } })).status, 422);
  const svar = await hentJob(s.adresse);
  assert.equal(svar.status, 422);
  assert.deepEqual(await svar.json(), { fejl: 'kan-ikke-behandles' });
});

test('job: /referat med x-job gemmes og kan hentes', async () => {
  const s = await start();
  const krop = { dele: [{ bidder: [{ startSek: 0, overlapSek: 0, varighedSek: 60, tekst: 'Vi bestiller stilladset.' }] }] };
  const svar = await postReferat(s.adresse, krop, { headers: { 'x-job': JOB } });
  assert.equal(svar.status, 200);
  const hentet = await hentJob(s.adresse);
  assert.equal(hentet.status, 200);
  assert.equal((await hentet.json()).referat.opsummering, 'HEMMELIGT-REFERAT');
  assert.equal(s.referat.kald, 1);
});

test('job: uden x-job (ældre apps) og med et ugyldigt id er alt som før, og intet gemmes', async () => {
  const s = await start();
  assert.equal((await post(s.adresse)).status, 200);
  assert.equal((await post(s.adresse, { headers: { 'x-job': 'ikke-et-id' } })).status, 200);
  assert.equal((await hentJob(s.adresse, 'ikke-et-id')).status, 404);
});

test('job: højst maksJobs gemte svar; de ældste færdige slettes først', async () => {
  const s = await start({ job: { maksJobs: 2 } });
  const ider = [JOB, JOB2, '9b2e3c1a-1111-4222-8333-444455556666'];
  for (const id of ider) assert.equal((await post(s.adresse, { headers: { 'x-job': id } })).status, 200);
  assert.equal((await hentJob(s.adresse, ider[0])).status, 404);
  assert.equal((await hentJob(s.adresse, ider[1])).status, 200);
  assert.equal((await hentJob(s.adresse, ider[2])).status, 200);
});

test('job: preflight tillader GET og x-job', async () => {
  const s = await start();
  const svar = await fetch(`${s.adresse}/job/${JOB}`, { method: 'OPTIONS', headers: { origin: OPRINDELSE, 'access-control-request-method': 'GET' } });
  assert.equal(svar.status, 204);
  assert.match(svar.headers.get('access-control-allow-methods'), /GET/);
  const pre = await fetch(`${s.adresse}/transskriber`, { method: 'OPTIONS', headers: { origin: OPRINDELSE, 'access-control-request-method': 'POST' } });
  assert.ok(pre.headers.get('access-control-allow-headers').includes('x-job'));
});
