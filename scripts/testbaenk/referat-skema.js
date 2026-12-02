'use strict';
// Referatets kvalitet og tid med og uden tvunget JSON-skema (december 2026).
// A: tvunget skema (response_format med skema, som før 2. dec. 2026). B: som serveren gør nu (skemaet sidst i prompten).
// Samme normalisering og talkontrol (server/src/referat.js). Kun opdigtede tekster (testlyd/*.txt,
// manuskripter.js og testbænkens FLEURS-facit). KOSTER PENGE (ca. 0,25 USD): spørg brugeren først.
// Brug: node --env-file=.env scripts/testbaenk/referat-skema.js [--gange 2]
// Skriver testlyd/baenk/referat-skema.json og testlyd/baenk/referat-skema.md (side om side).

const fs = require('node:fs');
const path = require('node:path');
const { lavReferat, SKEMA_INDLEDNING } = require('../../server/src/referat.js');
const { hentUdenGraense } = require('../../server/src/gemini.js');
const manuskripter = require('./manuskripter.js');
const { talNoejagtighed } = require('./maal.js');
const { tilfoejForbrug, KR_PR_USD } = require('./forbrug.js');

const ROD = path.resolve(__dirname, '..', '..');
const UD = path.join(ROD, 'testlyd/baenk');
const GANGE = Number(process.argv[process.argv.indexOf('--gange') + 1]) || 2;
const ORD_PR_SEK = 2.5;

const txt = (navn) => fs.readFileSync(path.join(ROD, 'testlyd', `${navn}.txt`), 'utf8').trim();
const manus = (...id) => id.map((i) => manuskripter.find((m) => m.id.startsWith(i)).tekst.replace(/\[lang pause\]/g, '')).join('\n');
const facit = (navn) => JSON.parse(fs.readFileSync(path.join(UD, 'lange', `${navn}.json`), 'utf8'));

/** Afsnit med anslåede tider (ca. 45 s hver), som Flash giver dem, så lange tekster får emner som i drift. */
function medAfsnit(tekst, varighedSek) {
  const saetninger = tekst.split(/(?<=[.!?])\s+/).filter(Boolean);
  const ialt = tekst.split(/\s+/).length;
  const afsnit = [];
  let ord = 0;
  let nu = null;
  for (const s of saetninger) {
    const sek = Math.round((ord / ialt) * varighedSek);
    if (!nu || sek - nu.sek >= 45) afsnit.push((nu = { sek, tekst: s }));
    else nu.tekst += ` ${s}`;
    ord += s.split(/\s+/).length;
  }
  return afsnit;
}

const TEKSTER = [
  { navn: 'byggemøde', tekst: txt('moede') },
  { navn: 'gåtur', tekst: txt('gaatur') },
  { navn: 'påmindelse', tekst: txt('paamindelse') },
  { navn: 'andet (oplæg)', tekst: txt('andet') },
  { navn: 'tal: rettelser', tekst: txt('tal-rettelser') },
  { navn: 'tal: datoer', tekst: txt('tal-datoer') },
  { navn: 'tal: uklare', tekst: txt('tal-uklare') },
  { navn: 'møde 5 min. (3 manuskripter)', tekst: manus('s17', 's07', 's13'), varighedSek: 300, emner: true },
  { navn: '20 min. (testbænk)', tekst: facit('trin-20m').facit, varighedSek: facit('trin-20m').sek, emner: true },
  { navn: '60 min. (testbænk)', tekst: facit('trin-60m').facit, varighedSek: facit('trin-60m').sek, emner: true },
].map((t) => {
  const varighedSek = t.varighedSek ?? Math.round(t.tekst.split(/\s+/).length / ORD_PR_SEK);
  return { ...t, varighedSek, afsnit: t.emner ? medAfsnit(t.tekst, varighedSek) : undefined };
});

/** Ét referat. A flytter skemaet fra prompten til response_format (som før 2. dec.). B sendes, som serveren gør. */
async function referat(t, variant) {
  let brug = null;
  const hent = async (url, v) => {
    const b = JSON.parse(v.body);
    if (variant === 'A' && !b.response_format.schema) {
      const [prompt, skema] = b.input[0].text.split(`\n\n${SKEMA_INDLEDNING}\n`);
      b.input[0].text = prompt;
      b.response_format = { type: 'text', mime_type: 'application/json', schema: JSON.parse(skema) };
    }
    const s = await hentUdenGraense(url, { ...v, body: JSON.stringify(b) });
    const json = s.json.bind(s);
    s.json = async () => { const x = await json(); brug = x.usage; return x; };
    return s;
  };
  const r = lavReferat({ noegle: process.env.GEMINI_API_KEY, model: 'gemini-3.8-flash', timeoutMs: 180000, hent });
  const t0 = Date.now();
  let ref = null;
  let fejl = null;
  try {
    ref = await r.lav({ tekst: t.tekst, titel: '', type: 'automatisk', varighedSek: t.varighedSek, afsnit: t.afsnit, signal: new AbortController().signal });
  } catch (e) {
    fejl = e.message;
  }
  const usd = brug ? ((brug.total_input_tokens ?? 0) * 0.75 + ((brug.total_output_tokens ?? 0) + (brug.total_thought_tokens ?? 0)) * 3.75) / 1e6 : 0;
  return { ms: Date.now() - t0, fejl, ref, usd, tal: ref ? talNoejagtighed(ref, t.tekst, []) : null };
}

const antal = (ref) => Object.fromEntries(Object.entries(ref ?? {}).filter(([, v]) => Array.isArray(v) && v.length).map(([k, v]) => [k, v.length]));

function somTekst(ref) {
  if (!ref) return '(intet referat)';
  const linjer = [`**${ref.titel}** (${ref.type})`, '', ref.opsummering ?? ref.renTekst ?? ''];
  for (const [k, v] of Object.entries(ref)) {
    if (!Array.isArray(v) || !v.length) continue;
    linjer.push('', `*${k}*`);
    for (const x of v) linjer.push(`- ${typeof x === 'string' ? x : Object.values(x).filter(Boolean).join(' · ')}`);
  }
  return linjer.join('\n');
}

(async () => {
  if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY mangler (node --env-file=.env …)');
  const ud = [];
  let usd = 0;
  for (const t of TEKSTER) {
    for (let g = 1; g <= GANGE; g++) {
      for (const variant of ['A', 'B']) {
        const r = await referat(t, variant);
        usd += r.usd;
        ud.push({ tekst: t.navn, variant, gang: g, ...r });
        console.log(`${t.navn.padEnd(30)} ${variant} #${g}: ${(r.ms / 1000).toFixed(1).padStart(5)} s  ${r.fejl ? `FEJL ${r.fejl}` : `${r.ref.type.padEnd(11)} tal ${r.tal.korrekte}/${r.tal.uklart}/${r.tal.forkerte}  ${JSON.stringify(antal(r.ref))}`}`);
      }
    }
  }
  tilfoejForbrug({ hvad: 'referat med og uden skema', usd });
  fs.writeFileSync(path.join(UD, 'referat-skema.json'), JSON.stringify(ud, null, 1));
  const md = ['# Referat med (A) og uden (B) tvunget skema', ''];
  for (const t of TEKSTER) {
    md.push(`## ${t.navn} (${Math.round(t.varighedSek / 60)} min.)`, '');
    for (const r of ud.filter((x) => x.tekst === t.navn && x.gang === 1)) md.push(`### ${r.variant} (${(r.ms / 1000).toFixed(1)} s)`, '', somTekst(r.ref), '');
  }
  fs.writeFileSync(path.join(UD, 'referat-skema.md'), md.join('\n'));
  const median = (v) => { const s = [...v].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
  for (const v of ['A', 'B']) {
    const x = ud.filter((r) => r.variant === v);
    console.log(`${v}: median ${(median(x.map((r) => r.ms)) / 1000).toFixed(1)} s, længste ${(Math.max(...x.map((r) => r.ms)) / 1000).toFixed(1)} s, fejl ${x.filter((r) => r.fejl).length}, forkerte tal ${x.reduce((s, r) => s + (r.tal?.forkerte ?? 0), 0)}`);
  }
  console.log(`Brugt: ${(usd * KR_PR_USD).toFixed(2)} kr.`);
})().catch((e) => { console.error('Fejl:', e.message); process.exit(1); });
