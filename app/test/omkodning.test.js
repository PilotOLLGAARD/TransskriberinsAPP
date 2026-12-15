import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afkod, wavAf, lydensFormat, WAV_BID_MS } from '../js/omkodning.js';

const fil = (navn) => new Uint8Array(readFileSync(new URL(`./lyd/${navn}`, import.meta.url)));

test('lydensFormat: samplerate og kanaler fra MP4 og MP3, så afkodningen ikke nedsampler', () => {
  for (const navn of ['tone-faststart.m4a', 'tone-moov-sidst.m4a', 'tone-3gp4.m4a']) {
    const f = lydensFormat(fil(navn), 'audio/mp4');
    assert.equal(f.rate, 8000, navn);
    assert.equal(f.kanaler, 1, navn);
  }
  assert.equal(lydensFormat(fil('tone.mp3'), 'audio/mpeg').rate, 8000);
  assert.equal(lydensFormat(fil('optagelse.webm'), 'audio/webm').rate, 48000);
  assert.equal(lydensFormat(new Uint8Array(100), 'audio/ogg;codecs=opus').rate, 48000);
  assert.equal(lydensFormat(new Uint8Array(100), 'audio/x-ukendt'), null);
});

test('lydensFormat: samplerate, kanaler og bitdybde fra WAV, FLAC og AAC (ADTS), så 96 kHz og 24 bit bevares', () => {
  const wav = new Uint8Array(44);
  const v = new DataView(wav.buffer);
  wav.set(new TextEncoder().encode('RIFF'), 0); wav.set(new TextEncoder().encode('WAVEfmt '), 8);
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, 96000, true);
  v.setUint32(28, 96000 * 6, true); v.setUint16(32, 6, true); v.setUint16(34, 24, true);
  wav.set(new TextEncoder().encode('data'), 36);
  assert.deepEqual(lydensFormat(wav, 'audio/wav'), { rate: 96000, kanaler: 2, bits: 24 });
  // En LIST-del før fmt springes over.
  const medList = new Uint8Array(56);
  medList.set(wav.slice(0, 12), 0); medList.set(new TextEncoder().encode('LIST'), 12); medList[16] = 4; medList.set(new TextEncoder().encode('INFO'), 20);
  medList.set(wav.slice(12, 44), 24);
  assert.deepEqual(lydensFormat(medList, ''), { rate: 96000, kanaler: 2, bits: 24 });

  // FLAC: STREAMINFO med 96 kHz, 2 kanaler, 24 bit (20 bit rate, 3 bit kanaler-1, 5 bit bits-1).
  const flac = new Uint8Array(42);
  flac.set(new TextEncoder().encode('fLaC'), 0);
  flac[4] = 0x80; flac[7] = 34;
  const rate = 96000, kan = 2, bits = 24;
  flac[18] = (rate >> 12) & 0xff; flac[19] = (rate >> 4) & 0xff;
  flac[20] = ((rate & 0xf) << 4) | ((kan - 1) << 1) | ((bits - 1) >> 4);
  flac[21] = ((bits - 1) & 0xf) << 4;
  assert.deepEqual(lydensFormat(flac, 'audio/flac'), { rate: 96000, kanaler: 2, bits: 24 });

  // ADTS: samplerate-indeks 3 = 48 kHz, 2 kanaler.
  const adts = new Uint8Array([0xff, 0xf1, (1 << 6) | (3 << 2), 2 << 6, 0, 0, 0]);
  assert.deepEqual(lydensFormat(adts, 'audio/aac'), { rate: 48000, kanaler: 2, bits: null });
  const adts22 = new Uint8Array([0xff, 0xf1, (1 << 6) | (7 << 2), 1 << 6, 0, 0, 0]);
  assert.equal(lydensFormat(adts22, '').rate, 22050);
});

test('afkod: konteksten laves med lydens egen samplerate, og alle kanaler kommer med', async () => {
  const rater = [];
  const kanaler = [new Float32Array([0, 0.5]), new Float32Array([0, -0.5])];
  const afk = await afkod(new Blob([fil('tone-faststart.m4a')]), 'audio/mp4', {
    lavKontekst: (rate) => {
      rater.push(rate);
      return { decodeAudioData: async () => ({ numberOfChannels: 2, sampleRate: rate, length: 2, getChannelData: (k) => kanaler[k] }) };
    },
  });
  assert.deepEqual(rater, [8000]);
  assert.equal(afk.rate, 8000);
  assert.equal(afk.kanaler.length, 2);
  assert.equal(afk.bits, 16);
  assert.equal(afk.varighedMs, 0.25);
});

test('afkod: ukendt samplerate giver 48 kHz; en fejl i afkodningen gives videre', async () => {
  const rater = [];
  await assert.rejects(afkod(new Blob([new Uint8Array(10)]), 'audio/x-ukendt', {
    lavKontekst: (rate) => { rater.push(rate); return { decodeAudioData: async () => { throw new Error('kan ikke'); } }; },
  }));
  assert.deepEqual(rater, [48000]);
});

const laesWav = async (blob) => {
  const b = new Uint8Array(await blob.arrayBuffer());
  const v = new DataView(b.buffer);
  const tekst = (i) => String.fromCharCode(...b.subarray(i, i + 4));
  return {
    riff: tekst(0), wave: tekst(8), fmt: tekst(12), data: tekst(36), format: v.getUint16(20, true), kanaler: v.getUint16(22, true),
    rate: v.getUint32(24, true), byteRate: v.getUint32(28, true), blok: v.getUint16(32, true), bits: v.getUint16(34, true),
    dataBytes: v.getUint32(40, true), riffStr: v.getUint32(4, true), laengde: b.length, v,
  };
};

test('wavAf: PCM med samme samplerate og kanaler, og 16-bit lyd kommer præcis tilbage', async () => {
  const rate = 48000;
  const venstre = new Float32Array(rate);
  const hoejre = new Float32Array(rate);
  for (let i = 0; i < rate; i++) {
    venstre[i] = ((i % 65536) - 32768) / 32768;
    hoejre[i] = -venstre[i] / 2;
  }
  const blob = wavAf({ rate, kanaler: [venstre, hoejre], bits: 16 }, 250, 750);
  assert.equal(blob.type, 'audio/wav');
  const w = await laesWav(blob);
  assert.deepEqual([w.riff, w.wave, w.fmt, w.data], ['RIFF', 'WAVE', 'fmt ', 'data']);
  assert.deepEqual([w.format, w.kanaler, w.rate, w.bits, w.blok, w.byteRate], [1, 2, 48000, 16, 4, 48000 * 4]);
  assert.equal(w.dataBytes, 24000 * 4);
  assert.equal(w.riffStr, w.laengde - 8);
  for (const i of [0, 1, 777, 23999]) {
    const kilde = 12000 + i;
    assert.equal(w.v.getInt16(44 + i * 4, true), Math.round(venstre[kilde] * 32768), `venstre ${i}`);
    assert.equal(w.v.getInt16(46 + i * 4, true), Math.round(hoejre[kilde] * 32768), `højre ${i}`);
  }
});

test('wavAf: 24 bit, når kilden har 24 bit; værdier uden for [-1, 1] klippes', async () => {
  const w = await laesWav(wavAf({ rate: 44100, kanaler: [new Float32Array([0.5, -1, 2, -3])], bits: 24 }, 0, 1000));
  assert.deepEqual([w.kanaler, w.rate, w.bits, w.blok, w.dataBytes], [1, 44100, 24, 3, 12]);
  const s24 = (i) => { const p = 44 + i * 3; const x = w.v.getUint8(p) | (w.v.getUint8(p + 1) << 8) | (w.v.getInt8(p + 2) << 16); return x; };
  assert.deepEqual([0, 1, 2, 3].map(s24), [4194304, -8388608, 8388607, -8388608]);
});

test('WAV-bidder er 5 min., under Transcribes grænse på 400 s', () => {
  assert.equal(WAV_BID_MS, 300000);
});
