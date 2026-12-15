// Sidste trin, når Google ikke kan læse lyden (brugerens ja 15. dec. 2026): telefonen afkoder bidden og sender den
// som WAV (PCM) med lydens egen samplerate og antal kanaler. Der nedsamples aldrig, og kanalerne bevares.
// 16 bit, eller 24 bit når filen selv har 24 bit (fx ALAC). Afkodet AAC har ingen bitdybde; 16 bit er langt under
// codec'ets egen støj, og en 16-bit kilde kommer byte for byte uændret igennem.
// Bruges kun, efter at Google har afvist bidden i den mindste størrelse, eller når filen ikke kan klippes.

import { kasser, find, u32, tekst } from './opdeling/mp4.js';

/** Bidder af den afkodede lyd: 5 min. (højst ca. 86 MB som 24-bit stereo ved 48 kHz, under Transcribes 400 s). */
export const WAV_BID_MS = 5 * 60 * 1000;
// Det, en browser kan afkode til (OfflineAudioContext); udenfor bruges 48 kHz.
const MIN_RATE = 8000;
const MAKS_RATE = 192000;
const STANDARD_RATE = 48000;

/** Første lydspor i en MP4: { rate, kanaler, bits } ud fra mdhd og stsd, eller null. */
function mp4Format(b) {
  let top;
  try {
    top = kasser(b);
  } catch {
    return null;
  }
  const moov = top.find((k) => k.type === 'moov');
  if (!moov) return null;
  const spor = kasser(b, moov.data, moov.slut).filter((k) => k.type === 'trak');
  for (const trak of spor) {
    const hdlr = find(b, trak, ['mdia', 'hdlr']);
    if (!hdlr || tekst(b, hdlr.data + 8) !== 'soun') continue;
    const mdhd = find(b, trak, ['mdia', 'mdhd']);
    const stsd = find(b, trak, ['mdia', 'minf', 'stbl', 'stsd']);
    const skala = mdhd ? u32(b, mdhd.data + (b[mdhd.data] === 1 ? 20 : 12)) : 0;
    // Lydindgangen i stsd: 8 bytes hoved, 6+2+8 bytes, derefter kanaler (2), bitdybde (2), 4 bytes og samplerate (16.16).
    const indgang = stsd ? stsd.data + 8 : -1;
    const kanaler = indgang >= 0 ? (b[indgang + 24] << 8) | b[indgang + 25] : 0;
    const bits = indgang >= 0 ? (b[indgang + 26] << 8) | b[indgang + 27] : 0;
    const stsdRate = indgang >= 0 ? u32(b, indgang + 32) >>> 16 : 0;
    const rate = skala >= MIN_RATE && skala <= MAKS_RATE ? skala : stsdRate;
    return { rate: rate || null, kanaler: kanaler || null, bits: bits || null };
  }
  return null;
}

/** MP3: samplerate fra den første ramme efter ID3. */
function mp3Format(b) {
  let i = 0;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) i = 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]);
  const RATE = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  for (; i + 4 <= b.length && i < 1024 * 1024; i++) {
    if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) continue;
    const v = (b[i + 1] >> 3) & 3;
    const sr = (b[i + 2] >> 2) & 3;
    if (v === 1 || sr === 3) continue;
    return { rate: RATE[v][sr], kanaler: (b[i + 3] >> 6) === 3 ? 1 : 2, bits: null };
  }
  return null;
}

/** WAV: fmt-delen (kan ligge efter fx en LIST-del). */
function wavFormat(b) {
  const l32 = (i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)) + b[i + 3] * 0x1000000;
  for (let p = 12; p + 8 <= b.length && p < 1024 * 1024; ) {
    const str = l32(p + 4);
    if (tekst(b, p) === 'fmt ' && p + 24 <= b.length) {
      return { rate: l32(p + 12) || null, kanaler: (b[p + 10] | (b[p + 11] << 8)) || null, bits: (b[p + 22] | (b[p + 23] << 8)) || null };
    }
    p += 8 + str + (str & 1);
  }
  return null;
}

/** FLAC: STREAMINFO lige efter "fLaC" (20 bit samplerate, 3 bit kanaler - 1, 5 bit bitdybde - 1). */
function flacFormat(b) {
  if (b.length < 22) return null;
  const rate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
  const kanaler = ((b[20] >> 1) & 7) + 1;
  const bits = (((b[20] & 1) << 4) | (b[21] >> 4)) + 1;
  return { rate: rate || null, kanaler, bits };
}

/** AAC i ADTS: samplerate-indeks og kanaler i den første rammes hoved. */
function adtsFormat(b) {
  const RATER = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const rate = RATER[(b[2] >> 2) & 0xf] ?? null;
  const kanaler = ((b[2] & 1) << 2) | (b[3] >> 6);
  return { rate, kanaler: kanaler || null, bits: null };
}

/** Lydens egen samplerate, kanaler og bitdybde ud fra filens bytes, så afkodningen aldrig nedsampler. */
export function lydensFormat(b, mime = '') {
  const m = String(mime).split(';')[0].trim().toLowerCase();
  if (tekst(b, 4) === 'ftyp') return mp4Format(b);
  if (tekst(b, 0) === 'RIFF' && tekst(b, 8) === 'WAVE') return wavFormat(b);
  if (tekst(b, 0) === 'fLaC') return flacFormat(b);
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return adtsFormat(b);
  if (m === 'audio/mpeg' || m === 'audio/mp3' || (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33)) return mp3Format(b);
  // Opus (WebM, Ogg) afkodes altid ved 48 kHz.
  if (/webm|ogg|opus/.test(m)) return { rate: 48000, kanaler: null, bits: null };
  return null;
}

/**
 * Afkoder lyden ved dens egen samplerate. Giver { rate, kanaler: [Float32Array], bits, varighedMs }.
 * lavKontekst(rate) giver en kontekst med decodeAudioData (i browseren en OfflineAudioContext).
 */
export async function afkod(blob, mime, { lavKontekst = standardKontekst } = {}) {
  const data = await blob.arrayBuffer();
  const format = lydensFormat(new Uint8Array(data), mime);
  const rate = format?.rate >= MIN_RATE && format.rate <= MAKS_RATE ? format.rate : STANDARD_RATE;
  const lyd = await lavKontekst(rate).decodeAudioData(data);
  const kanaler = Array.from({ length: lyd.numberOfChannels }, (_, k) => lyd.getChannelData(k));
  return { rate: lyd.sampleRate, kanaler, bits: format?.bits === 24 ? 24 : 16, varighedMs: (lyd.length / lyd.sampleRate) * 1000 };
}

function standardKontekst(rate) {
  const Kontekst = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Kontekst) throw new Error('afkodning ikke mulig');
  return new Kontekst(1, 1, rate);
}

/** Et stykke [fraMs, tilMs) af den afkodede lyd som WAV (PCM, samme samplerate og kanaler). */
export function wavAf({ rate, kanaler, bits = 16 }, fraMs, tilMs) {
  const laengde = kanaler[0]?.length ?? 0;
  const fra = Math.max(0, Math.min(laengde, Math.round((fraMs / 1000) * rate)));
  const til = Math.max(fra, Math.min(laengde, Math.round((tilMs / 1000) * rate)));
  const n = til - fra;
  const k = kanaler.length;
  const bytesPr = bits / 8;
  const dataBytes = n * k * bytesPr;
  const hoved = new DataView(new ArrayBuffer(44));
  const skriv = (pos, s) => [...s].forEach((c, i) => hoved.setUint8(pos + i, c.charCodeAt(0)));
  skriv(0, 'RIFF');
  hoved.setUint32(4, 36 + dataBytes, true);
  skriv(8, 'WAVE');
  skriv(12, 'fmt ');
  hoved.setUint32(16, 16, true);
  hoved.setUint16(20, 1, true);
  hoved.setUint16(22, k, true);
  hoved.setUint32(24, rate, true);
  hoved.setUint32(28, rate * k * bytesPr, true);
  hoved.setUint16(32, k * bytesPr, true);
  hoved.setUint16(34, bits, true);
  skriv(36, 'data');
  hoved.setUint32(40, dataBytes, true);
  // Skaleret med 2^(bits-1), så en 16- eller 24-bit kilde kommer præcis tilbage.
  const skala = 2 ** (bits - 1);
  const data = new Uint8Array(dataBytes);
  let p = 0;
  for (let i = fra; i < til; i++) {
    for (let c = 0; c < k; c++) {
      const v = Math.max(-skala, Math.min(skala - 1, Math.round(kanaler[c][i] * skala)));
      data[p++] = v & 0xff;
      data[p++] = (v >> 8) & 0xff;
      if (bits === 24) data[p++] = (v >> 16) & 0xff;
    }
  }
  return new Blob([hoved.buffer, data], { type: 'audio/wav' });
}
