// Hvor lang tid det anslås at tage, fra Send til referatet er sendt. Kun til skærmen, så brugeren ved,
// hvor længe appen skal være åben. Tallene bygger på testbænken 2. dec. 2026 (efter det hurtigere referat):
// 5 min. 25 s, 20 min. 60 s, 60 min. 100-150 s, 3 timer ca. 250 s, plus telefonens upload.

import { BIDDER } from './konfig.js';

// Telefonens optagelse er ca. 210 kbit/s (iPhone: 22 min. = 35 MB). Upload regnes med ca. 10 Mbit/s (4G).
const BYTES_PR_SEK = 26250;
const UPLOAD_BYTES_PR_SEK = 1.25e6;
// Et kald: ca. 10 s fast, ca. 2,3 s pr. minut lyd, og referatet ca. 8-15 s.
const FAST_SEK = 10;
const SEK_PR_MIN = 2.3;
const REFERAT_SEK = 8;
const REFERAT_LANG_SEK = 15;
const SAMTIDIGE = 3;

/** Anslået tid i sekunder, eller null, når længden ikke kendes. */
export function anslaaetSek({ varighedMs, bytes } = {}, bidder = BIDDER) {
  if (!Number.isFinite(varighedMs) || varighedMs <= 0) return null;
  const sek = varighedMs / 1000;
  const upload = (Number.isFinite(bytes) && bytes > 0 ? bytes : sek * BYTES_PR_SEK) / UPLOAD_BYTES_PR_SEK;
  let behandling;
  if (varighedMs <= bidder.delFraMs) {
    behandling = FAST_SEK + SEK_PR_MIN * (sek / 60) + REFERAT_SEK;
  } else {
    // Bidder på 30 min., højst 3 ad gangen: hver runde tager som én bid.
    const runder = Math.ceil(Math.ceil(varighedMs / bidder.bidMs) / (bidder.samtidige ?? SAMTIDIGE));
    behandling = runder * (FAST_SEK + SEK_PR_MIN * (bidder.bidMs / 60000)) + REFERAT_LANG_SEK;
  }
  return Math.round(upload + behandling);
}

/** Teksten til skærmen ud fra de sekunder, der anslås at være tilbage. null, når der intet skøn er. */
export function tilbageTekst(restSek) {
  if (restSek === null || restSek === undefined || !Number.isFinite(restSek)) return null;
  // Lidt over tiden er stadig "under 1 minut". Er det tydeligt over, siges det ærligt.
  if (restSek < -15) return 'Det tager lidt længere end ventet';
  if (restSek < 50) return 'Under 1 minut tilbage';
  const minutter = Math.max(1, Math.round(restSek / 60));
  return minutter === 1 ? 'Ca. 1 minut tilbage' : `Ca. ${minutter} minutter tilbage`;
}
