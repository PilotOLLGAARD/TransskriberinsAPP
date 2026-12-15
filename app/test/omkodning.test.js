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
