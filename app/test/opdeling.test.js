import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lavIndeks, planlaegBidder, lavBid, blobKilde, kanKlippes, beskriv } from '../js/opdeling/index.js';

const MIN = 60 * 1000;
const lyd = (navn) => new Blob([readFileSync(new URL(`./lyd/${navn}`, import.meta.url))]);
const bytes = async (b) => new Uint8Array(await b.arrayBuffer());
/** Enheder på ét sekund, som de formater, der deles op i sekunder. */
const sekunder = (antal) => Array.from({ length: antal }, (_, i) => ({ tidMs: i * 1000, fra: i * 10, til: i * 10 + 10 }));
const LILLE = { bidMs: 10000, overlapMs: 2000, delFraMs: 12000 };

function indeholder(stor, lille) {
  outer: for (let i = 0; i + lille.length <= stor.length; i++) {
    for (let j = 0; j < lille.length; j++) if (stor[i + j] !== lille[j]) continue outer;
    return i;
  }
  return -1;
}

// Plan for bidder

test('planlaegBidder: 34 min. giver én bid', () => {
  const p = planlaegBidder(34 * MIN, sekunder(34 * 60), { bidMs: 30 * MIN, overlapMs: 30000, delFraMs: 35 * MIN });
  assert.deepEqual(p, [{ nr: 0, startMs: 0, slutMs: 34 * MIN, overlapMs: 0, fraEnhed: 0, tilEnhed: 34 * 60 }]);
});

test('planlaegBidder: 3 timer giver 6 bidder med 30 s overlap', () => {
  const p = planlaegBidder(180 * MIN, sekunder(180 * 60), { bidMs: 30 * MIN, overlapMs: 30000, delFraMs: 35 * MIN });
  assert.equal(p.length, 6);
  assert.deepEqual(p.map((b) => b.startMs / 1000), [0, 1770, 3570, 5370, 7170, 8970]);
  assert.deepEqual(p.map((b) => b.slutMs / 1000), [1800, 3600, 5400, 7200, 9000, 10800]);
  assert.deepEqual(p.map((b) => b.overlapMs), [0, 30000, 30000, 30000, 30000, 30000]);
  assert.equal(p.at(-1).tilEnhed, 180 * 60);
});

test('planlaegBidder: en rest under 5 min. lægges til sidste bid', () => {
  const p = planlaegBidder(62 * MIN, sekunder(62 * 60), { bidMs: 30 * MIN, overlapMs: 30000, delFraMs: 35 * MIN });
  assert.deepEqual(p.map((b) => [b.startMs / 1000, b.slutMs / 1000]), [[0, 1800], [1770, 3720]]);
});

test('planlaegBidder: grænserne falder på enhedernes start, og overlappet er mindst det ønskede', () => {
  const enheder = Array.from({ length: 40 }, (_, i) => ({ tidMs: i * 5000, fra: i, til: i + 1 }));
  const p = planlaegBidder(200000, enheder, { bidMs: 60000, overlapMs: 7000, delFraMs: 70000 });
  for (const b of p) {
    assert.equal(b.startMs % 5000, 0);
    assert.equal(enheder[b.fraEnhed].tidMs, b.startMs);
  }
  assert.ok(p.slice(1).every((b) => b.overlapMs >= 7000), JSON.stringify(p));
  assert.equal(p[1].startMs, 50000, 'rundet ned fra 53 s');
});

test('kanKlippes: m4a, mp4, webm, mp3 og wav, men ikke ogg, flac og aac', () => {
  for (const m of ['audio/mp4', 'audio/x-m4a', 'audio/webm;codecs=opus', 'audio/mpeg', 'audio/wav']) assert.equal(kanKlippes(m), true, m);
  for (const m of ['audio/ogg', 'audio/flac', 'audio/aac', '']) assert.equal(kanKlippes(m), false, m);
});

// WAV

function wav(sek, { rate = 8000, kanaler = 1, ekstraChunk = false, dataStr } = {}) {
  const data = new Uint8Array(sek * rate * kanaler * 2);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7 + (i >> 9)) & 0xff;
  const fmt = new DataView(new ArrayBuffer(24));
  fmt.setUint32(0, 0x666d7420); fmt.setUint32(4, 16, true);
  fmt.setUint16(8, 1, true); fmt.setUint16(10, kanaler, true); fmt.setUint32(12, rate, true);
  fmt.setUint32(16, rate * kanaler * 2, true); fmt.setUint16(20, kanaler * 2, true); fmt.setUint16(22, 16, true);
  const liste = ekstraChunk ? [new TextEncoder().encode('LIST'), new Uint8Array([4, 0, 0, 0]), new TextEncoder().encode('INFO')] : [];
  const dataHoved = new DataView(new ArrayBuffer(8));
  dataHoved.setUint32(0, 0x64617461); dataHoved.setUint32(4, dataStr ?? data.length, true);
  const krop = [new TextEncoder().encode('WAVE'), new Uint8Array(fmt.buffer), ...liste, new Uint8Array(dataHoved.buffer), data];
  const riff = new DataView(new ArrayBuffer(8));
  riff.setUint32(0, 0x52494646); riff.setUint32(4, krop.reduce((s, d) => s + d.length, 0), true);
  return { blob: new Blob([new Uint8Array(riff.buffer), ...krop]), data };
}

test('wav: indekset har varigheden og enheder på ét sekund', async () => {
  const { blob } = wav(30, { ekstraChunk: true });
  const i = await lavIndeks(blobKilde(blob), 'audio/wav');
  assert.equal(i.format, 'wav');
  assert.equal(i.varighedMs, 30000);
  assert.equal(i.enheder.length, 30);
});

test('wav: en bid har sit eget hoved og præcis originalens prøver', async () => {
  const { blob, data } = wav(30);
  const kilde = blobKilde(blob);
  const i = await lavIndeks(kilde, 'audio/wav');
  const plan = planlaegBidder(i.varighedMs, i.enheder, LILLE);
  assert.equal(plan.length, 3);
  const b = await lavBid(kilde, i, plan[1]);
  const igen = await lavIndeks(blobKilde(b), 'audio/wav');
  assert.equal(igen.varighedMs, plan[1].slutMs - plan[1].startMs);
  const ud = await bytes(b);
  const fra = (plan[1].startMs / 1000) * 16000;
  assert.deepEqual(ud.slice(-16000 * 12), data.slice(fra, fra + 16000 * 12));
});

test('wav: en optager, der ikke skrev datastørrelsen færdig (0xFFFFFFFF eller 0), klippes til filens slutning', async () => {
  for (const dataStr of [0xffffffff, 0x80000000, 0]) {
    const i = await lavIndeks(blobKilde(wav(30, { dataStr }).blob), 'audio/wav');
    assert.ok(i, `datastørrelse ${dataStr}`);
    assert.equal(i.varighedMs, 30000);
  }
});

// MP3

test('mp3: ID3 springes over, og varigheden findes ud fra rammerne', async () => {
  const i = await lavIndeks(blobKilde(lyd('tone.mp3')), 'audio/mpeg');
  assert.equal(i.format, 'mp3');
  assert.ok(Math.abs(i.varighedMs - 30000) < 200, String(i.varighedMs));
});

test('mp3: bidder starter på en ramme, er uden Xing og har originalens bytes', async () => {
  const blob = lyd('tone.mp3');
  const original = await bytes(blob);
  const kilde = blobKilde(blob);
  const i = await lavIndeks(kilde, 'audio/mpeg');
  const plan = planlaegBidder(i.varighedMs, i.enheder, LILLE);
  assert.equal(plan.length, 3);
  let sum = 0;
  for (const p of plan) {
    const b = await bytes(await lavBid(kilde, i, p));
    assert.equal(b[0], 0xff, 'starter med en rammes synkronisering');
    assert.equal(indeholder(b, new TextEncoder().encode('Xing')), -1);
    assert.equal(indeholder(b, new TextEncoder().encode('Info')), -1);
    assert.ok(indeholder(original, b) > 0, 'bidden er et sammenhængende udsnit af originalen');
    const igen = await lavIndeks(blobKilde(new Blob([b])), 'audio/mpeg');
    assert.ok(Math.abs(igen.varighedMs - (p.slutMs - p.startMs)) <= 1000, `${igen.varighedMs} mod ${p.slutMs - p.startMs}`);
    sum += igen.varighedMs - p.overlapMs;
  }
  assert.ok(Math.abs(sum - i.varighedMs) <= 1000, 'bidderne dækker hele filen');
});

test('ødelagt eller ukendt lyd giver null', async () => {
  assert.equal(await lavIndeks(blobKilde(new Blob([new Uint8Array(500).fill(7)])), 'audio/mpeg'), null);
  assert.equal(await lavIndeks(blobKilde(new Blob(['RIFF....WAVEjunk'])), 'audio/wav'), null);
  assert.equal(await lavIndeks(blobKilde(lyd('tone.mp3')), 'audio/ogg'), null);
});

// Appens egne optagelser (Chromium: fragmenteret MP4 og WebM med klynger af ukendt størrelse)

const KORT = { bidMs: 4000, overlapMs: 1000, delFraMs: 5000 };

async function tjekBidder(navn, mime, valg, format) {
  const blob = lyd(navn);
  const original = await bytes(blob);
  const kilde = blobKilde(blob);
  const i = await lavIndeks(kilde, mime);
  assert.ok(i, 'kan indekseres');
  assert.equal(i.format, format);
  const plan = planlaegBidder(i.varighedMs, i.enheder, valg);
  assert.ok(plan.length >= 3, `${plan.length} bidder`);
  const bidder = [];
  for (const p of plan) {
    const b = await lavBid(kilde, i, p);
    const igen = await lavIndeks(blobKilde(b), mime);
    assert.ok(igen, `bid ${p.nr} kan læses igen`);
    assert.equal(igen.enheder[0].tidMs, 0, `bid ${p.nr} starter ved 0`);
    assert.ok(Math.abs(igen.varighedMs - (p.slutMs - p.startMs)) <= 1100, `bid ${p.nr}: ${igen.varighedMs} mod ${p.slutMs - p.startMs}`);
    bidder.push({ p, b: await bytes(b), igen });
  }
  return { original, i, bidder };
}

test('mp4f: hver bid har filens hoved, starter ved 0 og har originalens lyddata', async () => {
  const { original, i, bidder } = await tjekBidder('optagelse.mp4', 'audio/mp4;codecs=mp4a.40.2', KORT, 'mp4f');
  assert.ok(Math.abs(i.varighedMs - 12000) < 1500, String(i.varighedMs));
  const hovedLaengde = i.enheder[0].fra;
  for (const { p, b } of bidder) {
    assert.deepEqual(b.slice(0, hovedLaengde), original.slice(0, hovedLaengde), 'ftyp og moov er uændret');
    for (let e = p.fraEnhed; e < p.tilEnhed; e++) {
      const { moofTil, til } = i.enheder[e];
      assert.ok(indeholder(b, original.slice(moofTil, til)) > 0, `mdat i enhed ${e} er uændret`);
    }
  }
});

test('webm: hver bid har hoved, Info og Tracks, starter ved 0 og har hele klynger', async () => {
  const { original, i, bidder } = await tjekBidder('optagelse.webm', 'audio/webm;codecs=opus', { bidMs: 10000, overlapMs: 2000, delFraMs: 12000 }, 'webm');
  assert.ok(Math.abs(i.varighedMs - 30000) < 1500, String(i.varighedMs));
  assert.ok(i.enheder.length >= 3, 'klynger af ukendt størrelse findes på elementniveau');
  for (const { p, b } of bidder) {
    assert.deepEqual([...b.slice(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);
    for (let e = p.fraEnhed; e < p.tilEnhed; e++) {
      const { blokFra, til } = i.enheder[e];
      assert.ok(indeholder(b, original.slice(blokFra, til)) > 0, `lyden i klynge ${e} er uændret`);
    }
  }
});

test('mp4 og webm: ødelagte filer giver null', async () => {
  const halv = (await bytes(lyd('optagelse.mp4'))).slice(0, 300);
  assert.equal(await lavIndeks(blobKilde(new Blob([halv])), 'audio/mp4'), null);
  assert.equal(await lavIndeks(blobKilde(new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80])])), 'audio/webm'), null);
});

// Almindelig MP4 (Memoer, Samsung): ny moov med kun bidens prøver

import { kasser, find, u32 } from '../js/opdeling/mp4.js';

const kasse = (type, ...indhold) => {
  const data = indhold.flatMap((d) => [...d]);
  const b = new Uint8Array(8 + data.length);
  new DataView(b.buffer).setUint32(0, b.length);
  b.set(new TextEncoder().encode(type), 4);
  b.set(data, 8);
  return b;
};
const tal32 = (...v) => { const b = new Uint8Array(v.length * 4); const d = new DataView(b.buffer); v.forEach((x, i) => d.setUint32(i * 4, x)); return b; };
const tal64 = (...v) => { const b = new Uint8Array(v.length * 8); const d = new DataView(b.buffer); v.forEach((x, i) => d.setBigUint64(i * 8, BigInt(x))); return b; };

/** Prøvernes placering og størrelse i en fil med moov sidst og én chunk. */
function proever(b) {
  const moov = kasser(b).find((k) => k.type === 'moov');
  const stbl = find(b, moov, ['trak', 'mdia', 'minf', 'stbl']);
  const stsz = find(b, stbl, ['stsz']);
  const antal = u32(b, stsz.data + 8);
  const str = Array.from({ length: antal }, (_, i) => u32(b, stsz.data + 12 + 4 * i));
  let p = u32(b, find(b, stbl, ['stco']).data + 8);
  const pos = str.map((s) => { const x = p; p += s; return x; });
  return { moov, stbl, str, pos };
}

/** Samme fil, men med chunks på skiftevis 7 og 13 prøver (stsc med mange rækker) og evt. co64. */
function omChunk(original, { co64 = false } = {}) {
  const b = original.slice();
  const { moov, stbl, pos } = proever(b);
  const forste = [];
  const raekker = [];
  for (let i = 0, c = 0; i < pos.length; c++) {
    const n = Math.min(c % 2 ? 13 : 7, pos.length - i);
    forste.push(pos[i]);
    if (!raekker.length || raekker.at(-1)[1] !== n) raekker.push([c + 1, n]);
    i += n;
  }
  const boern = kasser(b, stbl.data, stbl.slut).filter((k) => !['stsc', 'stco'].includes(k.type)).map((k) => b.slice(k.start, k.slut));
  const stsc = kasse('stsc', tal32(0, raekker.length), ...raekker.map(([c, n]) => tal32(c, n, 1)));
  const co = co64 ? kasse('co64', tal32(0, forste.length), tal64(...forste)) : kasse('stco', tal32(0, forste.length), tal32(...forste));
  const nyStbl = kasse('stbl', ...boern, stsc, co);
  const delta = nyStbl.length - (stbl.slut - stbl.start);
  // Forfædrenes størrelser vokser med det samme. moov ligger sidst, så ingen positioner flytter sig.
  const ud = new Uint8Array(b.length + delta);
  ud.set(b.subarray(0, stbl.start));
  ud.set(nyStbl, stbl.start);
  ud.set(b.subarray(stbl.slut), stbl.start + nyStbl.length);
  const v = new DataView(ud.buffer);
  for (const sti of [[], ['trak'], ['trak', 'mdia'], ['trak', 'mdia', 'minf']]) {
    const k = sti.length ? find(b, moov, sti) : moov;
    v.setUint32(k.start, v.getUint32(k.start) + delta);
  }
  return ud;
}

async function tjekAlmindelig(original) {
  const kilde = blobKilde(new Blob([original]));
  const i = await lavIndeks(kilde, 'audio/mp4');
  assert.ok(i, 'kan indekseres');
  assert.equal(i.format, 'mp4');
  assert.ok(Math.abs(i.varighedMs - 30000) < 300, String(i.varighedMs));
  const plan = planlaegBidder(i.varighedMs, i.enheder, LILLE);
  assert.equal(plan.length, 3);
  let proeverIalt = 0;
  for (const p of plan) {
    const b = await bytes(await lavBid(kilde, i, p));
    const igen = await lavIndeks(blobKilde(new Blob([b])), 'audio/mp4');
    assert.ok(igen, `bid ${p.nr} kan læses igen`);
    assert.ok(Math.abs(igen.varighedMs - (p.slutMs - p.startMs)) <= 1100, `bid ${p.nr}: ${igen.varighedMs} mod ${p.slutMs - p.startMs}`);
    // Hver prøve i bidden er byte for byte en prøve fra originalen, i samme rækkefølge.
    const ny = proeverAf(b);
    const fra = i.enheder[p.fraEnhed].foersteProeve;
    const gammel = proeverAf(original);
    ny.forEach((x, k) => assert.deepEqual(b.subarray(x.pos, x.pos + x.str), original.subarray(gammel[fra + k].pos, gammel[fra + k].pos + gammel[fra + k].str)));
    proeverIalt += ny.length;
  }
  assert.ok(proeverIalt >= proeverAf(original).length, 'ingen prøver mangler');
  return i;
}

/** Alle prøver i en almindelig MP4 ud fra stsz, stsc og stco/co64: [{ pos, str }]. */
function proeverAf(b) {
  const moov = kasser(b).find((k) => k.type === 'moov');
  const stbl = find(b, moov, ['trak', 'mdia', 'minf', 'stbl']);
  const stsz = find(b, stbl, ['stsz']);
  const fast = u32(b, stsz.data + 4);
  const antal = u32(b, stsz.data + 8);
  const str = Array.from({ length: antal }, (_, k) => fast || u32(b, stsz.data + 12 + 4 * k));
  const co = find(b, stbl, ['stco']) || find(b, stbl, ['co64']);
  const bred = co.type === 'co64';
  const chunks = Array.from({ length: u32(b, co.data + 4) }, (_, k) => (bred ? u32(b, co.data + 8 + 8 * k) * 2 ** 32 + u32(b, co.data + 12 + 8 * k) : u32(b, co.data + 8 + 4 * k)));
  const stsc = find(b, stbl, ['stsc']);
  const raekker = Array.from({ length: u32(b, stsc.data + 4) }, (_, k) => [u32(b, stsc.data + 8 + 12 * k), u32(b, stsc.data + 12 + 12 * k)]);
  const ud = [];
  let s = 0;
  chunks.forEach((c, k) => {
    const n = raekker.filter(([f]) => f <= k + 1).at(-1)[1];
    let p = c;
    for (let j = 0; j < n && s < antal; j++, s++) { ud.push({ pos: p, str: str[s] }); p += str[s]; }
  });
  return ud;
}

test('mp4: moov sidst', async () => { await tjekAlmindelig(await bytes(lyd('tone-moov-sidst.m4a'))); });
test('mp4: faststart', async () => { await tjekAlmindelig(await bytes(lyd('tone-faststart.m4a'))); });
test('mp4: 3gp4 fra Samsung', async () => { await tjekAlmindelig(await bytes(lyd('tone-3gp4.m4a'))); });
test('mp4: stsc med flere rækker', async () => { await tjekAlmindelig(omChunk(await bytes(lyd('tone-moov-sidst.m4a')))); });
test('mp4: co64', async () => { await tjekAlmindelig(omChunk(await bytes(lyd('tone-moov-sidst.m4a')), { co64: true })); });

// Fejl i produktion 15. dec. 2026: en uploadet iPhone-fil på 44 min. kunne ikke klippes og blev sendt hel, og Google
// afviste den. En fil med et ekstra spor, en anden codec eller noget efter sidste kasse klippes nu alligevel.

/** Filen med moov sidst, hvor moov's børn er byttet ud (moov ligger sidst, så ingen positioner flytter sig). */
async function medMoov(lavBoern) {
  const b = await bytes(lyd('tone-moov-sidst.m4a'));
  const moov = kasser(b).find((k) => k.type === 'moov');
  const boern = kasser(b, moov.data, moov.slut).map((k) => b.slice(k.start, k.slut));
  return new Uint8Array([...b.subarray(0, moov.start), ...kasse('moov', ...lavBoern(boern, b))]);
}
/** Et spor med en anden handler (fx text eller vide) i hdlr. */
function sporMedHandler(trak, handler) {
  const kopi = trak.slice();
  const hdlr = find(kopi, { data: 8, slut: kopi.length }, ['mdia', 'hdlr']);
  kopi.set(new TextEncoder().encode(handler), hdlr.data + 8);
  return kopi;
}
/** Filen med en anden codec i stsd (fx ec-3 eller enca). */
async function medCodec(fourcc) {
  const b = await bytes(lyd('tone-moov-sidst.m4a'));
  const moov = kasser(b).find((k) => k.type === 'moov');
  const stsd = find(b, moov, ['trak', 'mdia', 'minf', 'stbl', 'stsd']);
  b.set(new TextEncoder().encode(fourcc), stsd.data + 12);
  return b;
}
const lydSpor = (b) => kasser(b, kasser(b).find((k) => k.type === 'moov').data, kasser(b).find((k) => k.type === 'moov').slut).filter((k) => k.type === 'trak');

test('mp4: et spor uden lyd (fx tekst eller billede) før lydsporet springes over, og bidderne har kun lydsporet', async () => {
  for (const handler of ['text', 'vide']) {
    const ud = await medMoov(([mvhd, trak, ...rest]) => [mvhd, sporMedHandler(trak, handler), trak, ...rest]);
    const i = await tjekAlmindelig(ud);
    const bid = await bytes(await lavBid(blobKilde(new Blob([ud])), i, planlaegBidder(i.varighedMs, i.enheder, LILLE)[1]));
    assert.equal(lydSpor(bid).length, 1, handler);
  }
});

test('mp4: to lydspor: det første bruges', async () => {
  const ud = await medMoov(([mvhd, trak, ...rest]) => [mvhd, trak, trak, ...rest]);
  const i = await lavIndeks(blobKilde(new Blob([ud])), 'audio/mp4');
  assert.ok(i, 'kan indekseres');
  const bid = await bytes(await lavBid(blobKilde(new Blob([ud])), i, planlaegBidder(i.varighedMs, i.enheder, LILLE)[0]));
  assert.equal(lydSpor(bid).length, 1);
});

test('mp4: en anden codec end AAC klippes også; krypteret lyd giver stadig null', async () => {
  for (const fourcc of ['ec-3', 'apac', '.mp3']) assert.ok(await lavIndeks(blobKilde(new Blob([await medCodec(fourcc)])), 'audio/mp4'), fourcc);
  assert.equal(await lavIndeks(blobKilde(new Blob([await medCodec('enca')])), 'audio/mp4'), null);
});

test('mp4: bytes efter sidste kasse (fx fyld fra en anden app) stopper ikke klipningen', async () => {
  const b = await bytes(lyd('tone-faststart.m4a'));
  const ud = new Uint8Array([...b, 0x00, 0x00, 0x00, 0x03, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48]);
  const i = await lavIndeks(blobKilde(new Blob([ud])), 'audio/mp4');
  assert.ok(i, 'kan indekseres');
  assert.ok(Math.abs(i.varighedMs - 30000) < 300, String(i.varighedMs));
});

test('mp4: et spor uden lyd alene giver null', async () => {
  const ud = await medMoov(([mvhd, trak, ...rest]) => [mvhd, sporMedHandler(trak, 'vide'), ...rest]);
  assert.equal(await lavIndeks(blobKilde(new Blob([ud])), 'audio/mp4'), null);
});

test('mp4: mdhd version 1 får bidens varighed og beholder sproget', async () => {
  const b = await bytes(lyd('tone-moov-sidst.m4a'));
  const moov = kasser(b).find((k) => k.type === 'moov');
  const mdhd = find(b, moov, ['trak', 'mdia', 'mdhd']);
  const d = new DataView(b.buffer, b.byteOffset);
  const skala = d.getUint32(mdhd.data + 12);
  const sprog = [...b.subarray(mdhd.data + 20, mdhd.data + 24)];
  // Samme mdhd som version 1: 64-bit tider. Kassen vokser 12 bytes, og det gør dens forfædre også.
  const ny = new Uint8Array(44);
  const v = new DataView(ny.buffer);
  v.setUint32(0, 44); ny.set(new TextEncoder().encode('mdhd'), 4); ny[8] = 1;
  v.setUint32(28, skala); v.setBigUint64(32, BigInt(d.getUint32(mdhd.data + 16))); ny.set(sprog, 40);
  const ud = new Uint8Array(b.length + 12);
  ud.set(b.subarray(0, mdhd.start));
  ud.set(ny, mdhd.start);
  ud.set(b.subarray(mdhd.slut), mdhd.start + 44);
  const uv = new DataView(ud.buffer);
  for (const k of [moov, find(b, moov, ['trak']), find(b, moov, ['trak', 'mdia'])]) uv.setUint32(k.start, uv.getUint32(k.start) + 12);

  const kilde = blobKilde(new Blob([ud]));
  const i = await lavIndeks(kilde, 'audio/mp4');
  const plan = planlaegBidder(i.varighedMs, i.enheder, LILLE);
  const bid = await bytes(await lavBid(kilde, i, plan[1]));
  const bm = find(bid, kasser(bid).find((k) => k.type === 'moov'), ['trak', 'mdia', 'mdhd']);
  const bv = new DataView(bid.buffer, bid.byteOffset);
  assert.equal(bid[bm.data], 1);
  const varighed = Number(bv.getBigUint64(bm.data + 24));
  assert.ok(Math.abs((varighed / skala) * 1000 - (plan[1].slutMs - plan[1].startMs)) < 1100, `varighed ${varighed}`);
  assert.deepEqual([...bid.subarray(bm.data + 32, bm.data + 36)], sprog);
});

// Ødelagte steder midt i filen: hellere null (sendes hel) end en fil, der stille bliver kortere

const indsaet = (b, pos, stykke) => new Uint8Array([...b.subarray(0, pos), ...stykke, ...b.subarray(pos)]);

test('mp3: lidt støj midt i filen springes over, og resten af filen kommer med', async () => {
  const b = await bytes(lyd('tone.mp3'));
  const foer = await lavIndeks(blobKilde(new Blob([b])), 'audio/mpeg');
  const ud = indsaet(b, foer.enheder[10].fra, new Uint8Array(500));
  const efter = await lavIndeks(blobKilde(new Blob([ud])), 'audio/mpeg');
  assert.ok(efter, 'kan stadig indekseres');
  assert.ok(Math.abs(efter.varighedMs - foer.varighedMs) < 100, `${efter.varighedMs} mod ${foer.varighedMs}`);
});

test('mp3: et langt ødelagt stykke midt i filen giver null i stedet for en kortere fil', async () => {
  const b = await bytes(lyd('tone.mp3'));
  const foer = await lavIndeks(blobKilde(new Blob([b])), 'audio/mpeg');
  const ud = indsaet(b, foer.enheder[10].fra, new Uint8Array(200 * 1024));
  assert.equal(await lavIndeks(blobKilde(new Blob([ud])), 'audio/mpeg'), null);
});

test('webm: et ødelagt stykke mellem to klynger giver null i stedet for en kortere fil', async () => {
  const b = await bytes(lyd('optagelse.webm'));
  const foer = await lavIndeks(blobKilde(new Blob([b])), 'audio/webm');
  const ud = indsaet(b, foer.enheder[1].fra, new Uint8Array(1000));
  assert.equal(await lavIndeks(blobKilde(new Blob([ud])), 'audio/webm'), null);
});

test('en optagelse, der blev afbrudt midt i det sidste stykke, kan stadig klippes', async () => {
  for (const [navn, mime] of [['optagelse.webm', 'audio/webm'], ['optagelse.mp4', 'audio/mp4']]) {
    const b = await bytes(lyd(navn));
    const i = await lavIndeks(blobKilde(new Blob([b.subarray(0, b.length - 300)])), mime);
    assert.ok(i && i.varighedMs > 0, `${navn} kan læses`);
  }
});

test('mp4f: indekset læses i store blokke, ikke én læsning pr. kasse (lageret på telefonen er langsomt)', async () => {
  const kilde = blobKilde(lyd('optagelse.mp4'));
  let kald = 0;
  const taeller = { ...kilde, laes: (...a) => { kald++; return kilde.laes(...a); } };
  assert.ok(await lavIndeks(taeller, 'audio/mp4'));
  assert.ok(kald <= 4, `${kald} læsninger`);
});

test('mp4f og webm: en bid hentes fra lageret i ét udsnit, ikke ét pr. fragment eller klynge', async () => {
  for (const [navn, mime, valg] of [['optagelse.mp4', 'audio/mp4', KORT], ['optagelse.webm', 'audio/webm', { bidMs: 10000, overlapMs: 2000, delFraMs: 12000 }]]) {
    const kilde = blobKilde(lyd(navn));
    let udsnit = 0;
    const taeller = { ...kilde, udsnit: (...a) => { udsnit++; return kilde.udsnit(...a); } };
    const i = await lavIndeks(taeller, mime);
    const p = planlaegBidder(i.varighedMs, i.enheder, valg)[1];
    assert.ok(p.tilEnhed - p.fraEnhed >= 2, 'bidden har flere enheder');
    await lavBid(taeller, i, p);
    assert.equal(udsnit, 1, `${navn}: ${udsnit} udsnit`);
  }
});

test('beskriv: filens opbygning som koder til advarslen, også når den ikke kan klippes', async () => {
  const b = await beskriv(blobKilde(lyd('tone-faststart.m4a')), 'audio/mp4');
  assert.deepEqual({ ...b, kasser: undefined }, { format: 'mp4', indeks: 'ja', kasser: undefined, maerke: 'M4A', spor: 'soun', fragmenteret: false, codec: 'mp4a', kanaler: 1, bits: 16, rate: 8000, tidsskala: 8000 });
  assert.ok(b.kasser.startsWith('ftyp,'), b.kasser);
  const f = await beskriv(blobKilde(lyd('optagelse.mp4')), 'audio/mp4');
  assert.equal(f.fragmenteret, true);
  const kort = await bytes(lyd('tone-faststart.m4a'));
  const afkortet = await beskriv(blobKilde(new Blob([kort.subarray(0, 200)])), 'audio/mp4');
  assert.equal(afkortet.indeks, 'nej');
  assert.match(afkortet.kasser, /afkortet/);
  assert.deepEqual(await beskriv(blobKilde(lyd('tone.mp3')), 'audio/ogg'), { format: 'ukendt', indeks: 'nej' });
  for (const v of Object.values(b)) assert.match(String(v), /^[A-Za-z0-9 .,_()?-]*$/);
});
