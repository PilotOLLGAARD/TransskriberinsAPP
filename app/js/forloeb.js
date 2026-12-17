import { FORTRYD_MS, OPBEVARING_MS, STATUS, efterGenstart } from './tilstand.js';
import * as standardOpdeling from './opdeling/index.js';
import { BIDDER } from './konfig.js';
import * as standardOmkodning from './omkodning.js';
import { nyJobId } from './transskribering.js';

// Optager og sender kan stå tilbage, hvis lageret svigtede. Dobbeltkald forhindres af eneAdgang.
const KAN_BEHANDLES = new Set([STATUS.GEMT, STATUS.FEJL, STATUS.OPTAGER, STATUS.SENDER]);
// En optagelse, der har gemt lyd for nylig, kan stadig køre i en anden fane.
const FRISK_MS = 30 * 1000;
// Højst så mange bidder af en lang optagelse sendes ad gangen (bidder.samtidige kan sætte et andet tal til målinger).
const SAMTIDIGE_BIDDER = 3;
// Blokeret eller tom bid: mindre bidder på 10 min. (efter en hel bid), derefter 5 min. (efter en på 10 min.).
const SMAA_TRIN = (bidder) => [bidder.smaaBidMs, bidder.smaaBidMs / 2];
// Google kunne ikke bruge lyden (400) eller filteret afviste den. Så prøves den i småbidder.
const PROEV_SMAA = new Set(['kanIkkeBehandles', 'blokeret']);
// Så meget kortere end bidden må afkodet lyd være (mindst 2 % af bidden), før resten står som hul: afkodere taber
// et øjeblik i enderne, og en fils målte længde kan være lidt for lang.
const REST_TOLERANCE_MS = 3000;
// Midlertidige fejl ventes ud så længe, før noten fejler. Login, dagsgrænse og formatfejl ventes ikke ud.
const VENT_MS = [20000, 60000];
const VENTES_UD = new Set(['net', 'forbindelse', 'tjeneste']);
// Forbindelsen svigtede, men serveren kan have gjort arbejdet færdigt: samme job hentes eller sendes igen.
// Ved alle andre fejl bruges et nyt job, så et gemt fejlsvar aldrig gives igen.
const FORBINDELSE = new Set(['net', 'forbindelse']);
// En hel note prøves kun selv igen, når forbindelsen blev afbrudt. Uden net får brugeren det at vide med det samme.
const HEL_VENTES_UD = new Set(['forbindelse']);
// Uden hentJob (tests) kendes intet job, og lyden sendes.
const ukendtJob = async () => { throw Object.assign(new Error('forbindelse'), { type: 'forbindelse', ukendtJob: true }); };
// Flash skriver et tidspunkt mindst hvert 30. s. Et spring på over 2 min. betyder, at tale kan være sprunget over
// (diagnosen 20. nov. 2026: 171 ord på 7½ min., uden fejl). Så behandles bidden som tom.
const MAKS_SPRING_SEK = 120;
// ... og kun når bidden har få ord pr. minut (diagnosen: 22 ord/min.; en almindelig samtale har ca. 100).
const MIN_ORD_PR_MIN = 60;
const standardVent = (ms, signal) => new Promise((ok) => {
  const t = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true });
});
// En del, der ikke kan klippes, sendes hel, men kun op til 2½ time (serverens grænse for ét kald).
const MAKS_UDELT_MS = 9000 * 1000;
// En lydfil, hvis længde ikke kunne læses, er måske lang: over ca. 35 min. ved 128 kbit/s går den i bidder.
const UKENDT_LANG_BYTES = 30 * 1000 * 1000;

/** En valgt lydfil, der stadig gemmes, eller som ikke blev gemt færdig. */
function erHalvFil(note) {
  return (note.kilde === 'fil' || note.kilde === 'filer') && note.status === STATUS.OPTAGER;
}

/** Fuldt lager hedder plads, så brugeren får at vide, hvad der skal til. */
function fejlTypeFor(e, reserve) {
  return e?.name === 'QuotaExceededError' ? 'plads' : (e?.type || reserve);
}

/**
 * Binder lager, login og afsendelse sammen. Lyd slettes kun, når mailen er accepteret,
 * eller brugeren selv vælger Slet. Alle fejl ender i en tilstand, hvor man kan prøve igen.
 */
export function lavForloeb({
  lager, login, sendLyd, sendMail, sendReferat, aktivAndetSted = async () => false, nu = Date.now, vedAendring = () => {}, vedUpload = () => {},
  vedBidder = () => {}, opdeling = standardOpdeling, bidder = BIDDER, vent = standardVent, omkodning = standardOmkodning,
  vedAdvarsel = () => {}, hentJob = ukendtJob,
}) {
  const igang = new Set();
  // Afsendelser, der kan stoppes, når brugeren sletter noten.
  const afbrydere = new Map();
  // Ændringer, der ikke kunne gemmes (fx fuldt lager). De vises, så skærmen aldrig hænger i "sender",
  // og forsvinder, når noten gemmes igen. Efter en genstart retter genoptag noten.
  const ugemte = new Map();

  function nyAfbryder(id) {
    const ctrl = new AbortController();
    afbrydere.set(id, ctrl);
    return ctrl.signal;
  }

  /**
   * Om en optagelse måske stadig kører et andet sted. aktive er låsene, andre faner holder,
   * eller null, når de ikke kan ses. Så afgør tiden siden sidste gemte stykke, og tvivl betyder ja.
   * Låsene skal læses efter noten: optageren tager sin lås, før noten findes.
   */
  function maaskeIGang(note, aktive) {
    if (note.status !== STATUS.OPTAGER) return false;
    if (aktive) return aktive.has(note.id);
    return nu() - (note.sidstAktiv ?? note.oprettet ?? 0) < FRISK_MS;
  }

  /** Gemmer og glemmer ændringer, der ikke kunne gemmes før. */
  async function skriv(id, felter) {
    await lager.opdaterNote(id, felter);
    ugemte.delete(id);
  }

  function huskUgemt(id, felter) {
    ugemte.set(id, { ...ugemte.get(id), ...felter });
  }

  async function opdaterTrygt(id, felter) {
    try {
      await skriv(id, felter);
    } catch {
      // Lyden er stadig gemt, og noten rettes ved næste start. Indtil da vises ændringen alligevel.
      huskUgemt(id, felter);
    }
  }

  /**
   * Mailen er modtaget: noten bliver i OPBEVARING_MS med referat og PDF, så den kan sendes igen.
   * Status skrives før lyden slettes, så et nedbrud imellem kun efterlader lyd, aldrig en tabt note.
   */
  async function markerSendt(id) {
    await lager.opdaterNote(id, { status: STATUS.SENDT, sendt: nu(), fejlType: undefined, maaskeSendt: undefined, fremdrift: undefined });
    await lager.sletLyd(id);
  }

  /** Delene på noten: filer (hver med sin type) eller dele af en afbrudt optagelse. */
  function delePaa(note) {
    if (note.kilde === 'filer' && Array.isArray(note.filer)) return note.filer.map((f) => ({ mime: f.mime, filnavn: f.navn, varighedMs: f.varighedMs }));
    const antal = note.dele ?? 1;
    // Med én del er notens længde delens længde. Afbrudte deles længde findes ved klipningen.
    return Array.from({ length: antal }, () => ({ mime: note.mime, ...(antal === 1 ? { varighedMs: note.varighedMs } : {}) }));
  }

  /**
   * Bidderne for én del. Kan lyden klippes, planlægges bidder på 30 min.; ellers er hele delen én bid.
   * Kun til denne afsendelse: indekset gemmes ikke, planen gør (så tekster altid hører til samme bid).
   */
  async function planForDel(kilde, del, gemtPlan) {
    const indeks = await opdeling.lavIndeks(kilde, del.mime).catch(() => null);
    if (gemtPlan) return { kilde, indeks, plan: gemtPlan };
    if (!indeks) {
      // Ukendt eller ødelagt indpakning: delen sendes hel, som før, hvis den ikke er for lang til ét kald.
      if (Number.isFinite(del.varighedMs) && del.varighedMs > MAKS_UDELT_MS) throw Object.assign(new Error('forLangUdelt'), { type: 'forLangUdelt' });
      return { kilde, indeks, plan: [{ nr: 0, startMs: 0, slutMs: del.varighedMs ?? null, overlapMs: 0, hel: true }] };
    }
    const plan = opdeling.planlaegBidder(indeks.varighedMs, indeks.enheder, bidder);
    // Én bid: delen sendes, som den er gemt, uden ny indpakning.
    if (plan.length === 1) plan[0].hel = true;
    return { kilde, indeks, plan, varighedMs: indeks.varighedMs };
  }

  /**
   * Mindre bidder af en bid (størrelse str: 10, derefter 5 min.), når Googles filter afviste den, eller den kom tom
   * tilbage. Tider i forhold til delen. [] når bidden ikke kan deles.
   */
  function delPlan(indeks, bid, str) {
    if (!indeks || !Number.isFinite(bid.slutMs) || !str) return [];
    const enheder = indeks.enheder.slice(bid.fraEnhed, bid.tilEnhed).map((e) => ({ ...e, tidMs: e.tidMs - bid.startMs }));
    const varighed = bid.slutMs - bid.startMs;
    if (varighed <= str || enheder.length < 2) return [];
    return opdeling.planlaegBidder(varighed, enheder, { bidMs: str, overlapMs: bidder.overlapMs, delFraMs: str })
      .map((s, k) => ({
        nr: k, startMs: bid.startMs + s.startMs, slutMs: bid.startMs + s.slutMs,
        overlapMs: k === 0 ? bid.overlapMs : s.overlapMs, fraEnhed: bid.fraEnhed + s.fraEnhed, tilEnhed: bid.fraEnhed + s.tilEnhed,
      }));
  }

  const antalOrd = (svar) => String(svar?.tekst ?? '').split(/\s+/).filter(Boolean).length;

  /** Et spring på over MAKS_SPRING_SEK mellem Flashs tider (eller til bidens slutning). Kun med mindst tre tider. */
  function harSpring(svar, varighedMs) {
    const tider = (Array.isArray(svar?.afsnit) ? svar.afsnit : []).map((a) => a?.sek).filter(Number.isFinite);
    if (tider.length < 3) return false;
    if (Number.isFinite(varighedMs) && antalOrd(svar) / (varighedMs / 60000) >= MIN_ORD_PR_MIN) return false;
    const punkter = [0, ...tider, Number.isFinite(varighedMs) ? varighedMs / 1000 : tider.at(-1)];
    return punkter.some((p, i) => i > 0 && p - punkter[i - 1] > MAKS_SPRING_SEK);
  }

  const somResultat = (svar) => ({ tekst: svar.tekst || '', ...(Array.isArray(svar.afsnit) ? { afsnit: svar.afsnit } : {}) });

  /** Et svar uden et eneste ord, hverken i teksten eller i afsnittene. */
  function erTomtSvar(svar) {
    const afsnit = Array.isArray(svar?.afsnit) ? svar.afsnit.map((a) => a?.tekst ?? '').join('') : '';
    return !String(svar?.tekst ?? '').trim() && !afsnit.trim();
  }

  // Bidderne i en del er et træ: en bid, der blev delt, har { smaa: { plan, tekster } } i stedet for sin tekst.
  // sti er numrene fra den øverste bid og ned, fx [1, 2, 0].
  function* bladeAf(svar, bid, sti) {
    if (svar?.smaa) for (const s of svar.smaa.plan) yield* bladeAf(svar.smaa.tekster[s.nr], s, [...sti, s.nr]);
    else yield { bid, svar, sti };
  }
  function* blade(t) {
    for (const bid of t.plan) yield* bladeAf(t.tekster[bid.nr], bid, [bid.nr]);
  }
  /** Som blade, men en delt bid, hvis småbidder alle mangler, giver sin egen tekst (forrige) i stedet for huller. */
  function* bladeMedReserveAf(svar, bid) {
    if (!svar?.smaa) {
      yield { bid, svar };
      return;
    }
    const under = svar.smaa.plan.flatMap((s) => [...bladeMedReserveAf(svar.smaa.tekster[s.nr], s)]);
    if (svar.smaa.forrige && under.every((b) => b.svar?.mangler)) yield { bid, svar: svar.smaa.forrige };
    else yield* under;
  }
  function* bladeMedReserve(t) {
    for (const bid of t.plan) yield* bladeMedReserveAf(t.tekster[bid.nr], bid);
  }
  function saetSvar(t, sti, svar) {
    let tekster = t.tekster;
    for (const nr of sti.slice(0, -1)) tekster = tekster[nr].smaa.tekster;
    tekster[sti.at(-1)] = svar;
  }

  /**
   * Transskriberer hver bid af hver del, højst SAMTIDIGE ad gangen, og laver ét referat via /referat.
   * Hver bids tekst gemmes, så snart den kommer, så et genforsøg aldrig sender noget, der er betalt.
   * Blokerer Googles filter en bid, eller kommer den tom tilbage, prøves den i mindre bidder (10, derefter 5 min.);
   * en tom bid på 5 min. prøves med den anden model. Først derefter mangler den, og det står i referatet.
   * Midlertidige fejl (net, tjeneste) ventes ud og prøves igen, før noten fejler.
   * helFejlede: hele lyden blev sendt og afvist (400 eller filteret). Så sendes den ikke hel igen, men i småbidder.
   */
  async function behandlBidder(id, note, bevis, signal, { helFejlede = false } = {}) {
    const dele = delePaa(note);
    // Tilstanden: { [del]: { plan, varighedMs, tekster: { [nr]: { tekst, afsnit } | { mangler } | { smaa: { plan, tekster } } } } }.
    const tilstand = JSON.parse(JSON.stringify(note.bidder ?? {}));
    // Prøv igen efter "kunne ikke behandles": ingen bid gav tekst sidst. Bidder, Google afviste, prøves igen
    // (det kan have været midlertidigt). Tomme bidder (ingen tale) sendes ikke igen.
    // En afkodning, der aldrig blev færdig (telefonen lukkede appen, fx for lidt hukommelse), prøves ikke af sig selv
    // igen: bidden mangler, og det står i referatet. Prøv igen prøver den.
    for (const t of Object.values(tilstand)) for (const b of [...blade(t)]) if (b.svar?.afkoder) saetSvar(t, b.sti, { mangler: true, tekst: '', ulaeselig: true });
    if (note.status === STATUS.FEJL && PROEV_SMAA.has(note.fejlType)) {
      for (const t of Object.values(tilstand)) for (const b of [...blade(t)]) if (b.svar?.mangler && !b.svar.tom && !b.svar.rest) saetSvar(t, b.sti, undefined);
    }
    // Alle deles lyd i én gennemgang af lageret. En del uden lyd (appen lukket lige efter Fortsæt) er ikke med.
    const kildePr = await lager.lavKilder(id);
    const tom = (d) => !kildePr.has(d) || kildePr.get(d).stoerrelse === 0;
    const enBid = (tekst) => ({ plan: [{ nr: 0, startMs: 0, slutMs: null, overlapMs: 0, hel: true }], tekster: { 0: { tekst } } });
    // En note fra før bidderne: en gemt deltekst er en færdig del uden tider. Teksterne hørte til delene med lyd.
    const medLyd = dele.map((_, d) => d).filter((d) => !tom(d));
    (note.deltekster ?? []).forEach((tekst, i) => {
      const d = medLyd[i];
      if (typeof tekst === 'string' && d !== undefined && !tilstand[d]) tilstand[d] = enBid(tekst);
    });
    for (let d = 0; d < dele.length; d++) if (tom(d) && !tilstand[d]) tilstand[d] = { ...enBid(''), varighedMs: 0 };
    // Hver gemning skriver hele tilstanden. En, der fejler (fx fuldt lager), stopper ikke de næste.
    let skriv = Promise.resolve();
    const gem = () => {
      const kopi = JSON.parse(JSON.stringify(tilstand));
      const skrivNu = () => lager.opdaterNote(id, { bidder: kopi });
      skriv = skriv.then(skrivNu, skrivNu);
      return skriv.catch(() => {});
    };

    const kilder = [];
    for (let d = 0; d < dele.length; d++) {
      if (tilstand[d] && [...blade(tilstand[d])].every((b) => b.svar)) continue;
      const p = await planForDel(kildePr.get(d), dele[d], tilstand[d]?.plan);
      kilder[d] = p;
      tilstand[d] ??= { plan: p.plan, tekster: {} };
      if (p.varighedMs) tilstand[d].varighedMs = p.varighedMs;
    }
    await gem();

    // Opgaverne: hver bid (på et hvilket som helst trin), der mangler sin tekst.
    const ventende = [];
    for (const [d, t] of Object.entries(tilstand)) for (const b of blade(t)) if (!b.svar) ventende.push({ d: Number(d), bid: b.bid, sti: b.sti });
    const meld = () => {
      const alle = Object.values(tilstand).flatMap((t) => [...blade(t)]);
      vedBidder(id, { ialt: alle.length, faerdige: alle.filter((b) => b.svar).length });
    };
    meld();

    let fejl = null;
    // Til advarslen til Rasmus: hvor mange bidder Google afviste, og hvordan det gik. Kun tal.
    const tal = { afvist: helFejlede ? 1 : 0, blokeret: 0, wav: 0, wavOk: 0, afkodningFejlet: 0 };
    // Den afkodede lyd til WAV-bidderne: kun én kilde ad gangen i hukommelsen.
    const afkodet = new Map();
    function afkodetLyd(d, kb) {
      const noegle = `${d}:${kb.hel ? 'hel' : `${kb.fraEnhed}-${kb.tilEnhed}`}`;
      if (!afkodet.has(noegle)) {
        afkodet.clear();
        const { kilde, indeks } = kilder[d];
        const lyd = (async () => (kb.hel ? kilde.udsnit(0, kilde.stoerrelse) : opdeling.lavBid(kilde, indeks, kb)))();
        afkodet.set(noegle, lyd.then((b) => omkodning.afkod(b, dele[d].mime)));
      }
      return afkodet.get(noegle);
    }
    // Bytes sendt af de bidder, der er i gang, kun til skærmen.
    const upload = new Map();
    const meldUpload = () => {
      let sendt = 0;
      let ialt = 0;
      for (const u of upload.values()) { sendt += u.sendt; ialt += u.ialt; }
      vedUpload(id, sendt, ialt);
    };

    /** Midlertidige fejl ventes ud (20 s, derefter 60 s), så en kortvarig fejl hos Google eller på nettet ikke stopper noten. */
    async function medVent(arbejde) {
      for (let i = 0; ; i++) {
        try {
          return await arbejde();
        } catch (e) {
          const plan = bidder.ventMs ?? VENT_MS;
          if (!VENTES_UD.has(e?.type) || i >= plan.length || signal.aborted || fejl) throw e;
          await vent(plan[i], signal);
          if (signal.aborted) throw e;
        }
      }
    }

    async function send({ d, bid, sti }) {
      const del = dele[d];
      const { kilde, indeks } = kilder[d];
      // En WAV-bid er et stykke af den afkodede lyd fra den bid, Google ikke kunne læse.
      let lyd;
      if (bid.wav) {
        try {
          lyd = omkodning.wavAf(await afkodetLyd(d, bid.wav.kilde), bid.wav.fraMs, bid.wav.tilMs);
        } catch {
          if (signal.aborted || fejl) return;
          tal.afkodningFejlet++;
          saetSvar(tilstand[d], sti, { mangler: true, tekst: '', ulaeselig: true });
          await gem();
          meld();
          return;
        }
      } else lyd = bid.hel ? await kilde.udsnit(0, kilde.stoerrelse) : await opdeling.lavBid(kilde, indeks, bid);
      if (signal.aborted || fejl) return;
      const mime = bid.wav ? 'audio/wav' : del.mime;
      const varighedMs = Number.isFinite(bid.slutMs) ? bid.slutMs - bid.startMs : undefined;
      // Næste trin: 10 min. efter en hel bid, 5 min. efter en bid på 10 min. Derefter kan bidden ikke deles mere.
      const naesteStr = SMAA_TRIN(bidder)[sti.length - 1];
      const plan = bid.wav ? [] : delPlan(indeks, bid, naesteStr);
      const sendBid = (reserve = false) => {
        // Et job pr. forsøg. Svigtede forbindelsen, sendes samme job igen: serveren giver så sit svar uden nyt kald.
        let job = nyJobId();
        return medVent(() => {
        const noegle = {};
        // smaabidder: appen kan dele bidden, så serveren giver en blokering videre i stedet for at bruge Transcribe.
        return sendLyd(lyd, mime, bevis, {
          kunTekst: true, afsnit: true, smaabidder: plan.length > 0, reserve, varighedMs, oprettet: note.oprettet, job,
        }, undefined, {
          signal,
          // Skærmen viser bidder; "referatet laves" først, når alle bidder er færdige.
          vedSendt: () => {},
          vedFremdrift: (sendt, ialt) => { upload.set(noegle, { sendt, ialt }); meldUpload(); },
        }).catch((e) => {
          if (!FORBINDELSE.has(e?.type)) job = nyJobId();
          throw e;
        }).finally(() => upload.delete(noegle));
        });
      };
      const delOp = async (forrige) => {
        saetSvar(tilstand[d], sti, { smaa: { plan, tekster: {}, ...(forrige ? { forrige } : {}) } });
        for (const s of plan) ventende.push({ d, bid: s, sti: [...sti, s.nr] });
        await gem();
        meld();
        vaek();
      };
      /**
       * Sidste trin: Google kunne ikke læse bidden i den mindste størrelse (eller filen kan ikke klippes). Lyden afkodes
       * på telefonen og sendes som WAV i bidder på 5 min. (samme samplerate og kanaler, omkodning.js).
       * Forsøget gemmes først, så en telefon, der lukker appen under afkodningen, ikke prøver igen og igen af sig selv.
       */
      const tilWav = async () => {
        saetSvar(tilstand[d], sti, { afkoder: true });
        await gem();
        const kb = { hel: Boolean(bid.hel), fraEnhed: bid.fraEnhed, tilEnhed: bid.tilEnhed, startMs: bid.startMs, slutMs: bid.slutMs };
        let afk;
        try {
          afk = await afkodetLyd(d, kb);
        } catch {
          afk = null;
        }
        if (signal.aborted || fejl) {
          saetSvar(tilstand[d], sti, undefined);
          await gem();
          return;
        }
        if (!afk || !(afk.varighedMs > 0)) {
          tal.afkodningFejlet++;
          saetSvar(tilstand[d], sti, { mangler: true, tekst: '', ulaeselig: true });
          await gem();
          meld();
          return;
        }
        const str = bidder.wavBidMs ?? omkodning.WAV_BID_MS;
        const enheder = Array.from({ length: Math.ceil(afk.varighedMs / 1000) }, (_, i) => ({ tidMs: i * 1000 }));
        const wavPlan = opdeling.planlaegBidder(afk.varighedMs, enheder, { bidMs: str, overlapMs: bidder.overlapMs, delFraMs: str })
          .map((s, k) => ({
            nr: k, startMs: bid.startMs + s.startMs, slutMs: bid.startMs + Math.min(s.slutMs, afk.varighedMs),
            overlapMs: k === 0 ? bid.overlapMs : s.overlapMs, wav: { kilde: kb, fraMs: s.startMs, tilMs: Math.min(s.slutMs, afk.varighedMs) },
          }));
        tal.wav += wavPlan.length;
        // Gav afkodningen kortere lyd end bidden (fx en afkortet fil), står resten som hul med tidsrum i stedet for at
        // forsvinde uden et ord. Den sendes aldrig: den findes ikke i den afkodede lyd.
        const forventetMs = Number.isFinite(bid.slutMs) ? bid.slutMs - bid.startMs : null;
        const tekster = {};
        if (forventetMs !== null && forventetMs - afk.varighedMs > Math.max(REST_TOLERANCE_MS, forventetMs * 0.02)) {
          const nr = wavPlan.length;
          wavPlan.push({ nr, startMs: bid.startMs + afk.varighedMs, slutMs: bid.slutMs, overlapMs: 0, rest: true });
          tekster[nr] = { mangler: true, tekst: '', ulaeselig: true, rest: true };
        }
        saetSvar(tilstand[d], sti, { smaa: { plan: wavPlan, tekster } });
        for (const s of wavPlan) if (!s.rest) ventende.push({ d, bid: s, sti: [...sti, s.nr] });
        await gem();
        meld();
        vaek();
      };
      // Hele lyden er allerede afvist: den deles straks i stedet for at blive sendt hel igen. Kan den ikke deles, afkodes den.
      if (helFejlede && bid.hel && sti.length === 1) return plan.length ? delOp() : tilWav();
      /** Den anden model. Fejler den (blokeret, net, dagsgrænse), gives null: den har ingen bedre tekst. */
      const reserve = async () => {
        try {
          return await sendBid(true);
        } catch {
          return null;
        }
      };
      let resultat;
      try {
        let svar = await sendBid();
        // En tom bid godtages aldrig som stilhed: den prøves én gang til.
        if (erTomtSvar(svar) && !signal.aborted && !fejl) svar = await sendBid();
        // Fejlede en anden bid imens (eller blev afsendelsen stoppet), er bidden ikke prøvet færdig. Den sendes igen ved Prøv igen.
        if (erTomtSvar(svar) && (signal.aborted || fejl)) return;
        if (erTomtSvar(svar) && plan.length) return delOp();
        // Tale sprunget over: mindre bidder, eller på det mindste trin den anden model. Teksten med flest ord bruges.
        if (harSpring(svar, varighedMs) && !signal.aborted && !fejl) {
          if (plan.length) return delOp(somResultat(svar));
          // Flashs tekst er betalt: den gemmes først, så en genstart aldrig sender bidden igen.
          saetSvar(tilstand[d], sti, somResultat(svar));
          await gem();
          const anden = await reserve();
          if (antalOrd(anden) > antalOrd(svar)) svar = anden;
        }
        // Den mindste bid: den anden model prøver (Transcribe, inden for dens grænse).
        if (erTomtSvar(svar)) svar = (await reserve()) ?? svar;
        if (erTomtSvar(svar) && (signal.aborted || fejl)) return;
        resultat = erTomtSvar(svar) ? { mangler: true, tom: true, tekst: '' } : somResultat(svar);
      } catch (e) {
        if (!PROEV_SMAA.has(e?.type)) throw e;
        if (e.type === 'kanIkkeBehandles') tal.afvist++;
        else tal.blokeret++;
        // Googles filter, eller Google kunne ikke bruge lyden: bidden prøves i mindre bidder, som klipningen pakker
        // på ny af hele lydrammer. Kan Google stadig ikke læse den mindste bid, afkodes den og sendes som WAV.
        // Først derefter (eller ved filteret) mangler den, og det står i referatet.
        if (plan.length) return delOp();
        if (e.type === 'kanIkkeBehandles' && !bid.wav) return tilWav();
        resultat = { mangler: true, tekst: '', ...(e.type === 'kanIkkeBehandles' ? { ulaeselig: true } : {}) };
      }
      if (bid.wav && !resultat.mangler) tal.wavOk++;
      saetSvar(tilstand[d], sti, resultat);
      await gem();
      meld();
    }

    // Arbejderne venter på hinanden: en bid, der bliver delt, lægger nye opgaver i køen.
    let aktive = 0;
    let vaekkere = [];
    const vaek = () => { const v = vaekkere; vaekkere = []; v.forEach((ok) => ok()); };
    async function arbejder() {
      for (;;) {
        if (fejl || signal.aborted) return;
        if (!ventende.length) {
          if (!aktive) return;
          await new Promise((ok) => vaekkere.push(ok));
          continue;
        }
        const naeste = ventende.shift();
        aktive++;
        try {
          await send(naeste);
        } catch (e) {
          fejl ??= e;
        } finally {
          aktive--;
          vaek();
        }
      }
    }
    await Promise.all(Array.from({ length: bidder.samtidige ?? SAMTIDIGE_BIDDER }, arbejder));
    await skriv.catch(() => {});
    if (signal.aborted) throw Object.assign(new Error('net'), { type: 'net' });
    if (fejl) throw fejl;

    /** Advarsel til Rasmus, når Google afviste lyd. Kun tal og koder: ingen titel, tekst eller mailadresser. */
    const advar = async (udfald) => {
      if (!tal.afvist && !tal.blokeret && !tal.afkodningFejlet) return;
      try {
        const alleBlade = Object.values(tilstand).flatMap((t) => [...blade(t)]);
        let fil = null;
        try {
          fil = (await opdeling.beskriv?.(kildePr.get(0), dele[0]?.mime)) ?? null;
        } catch { /* kun til advarslen */ }
        vedAdvarsel(id, {
          udfald, ...tal,
          bidder: alleBlade.length, huller: alleBlade.filter((b) => b.svar?.mangler && !b.svar.tom).length,
          dele: dele.length, kilde: note.kilde ?? 'optagelse', mime: dele[0]?.mime ?? note.mime,
          varighedMs: note.varighedMs, bytes: [...kildePr.values()].reduce((s, k) => s + (k?.stoerrelse ?? 0), 0), fil,
        });
      } catch { /* advarslen må aldrig stoppe referatet */ }
    };

    const tilServer = dele.map((del, d) => {
      const t = tilstand[d];
      const bidListe = [...bladeMedReserve(t)].map(({ bid: b, svar: s }) => ({
        tom: s.tom === true,
        startSek: b.startMs / 1000, overlapSek: b.overlapMs / 1000,
        varighedSek: Number.isFinite(b.slutMs) ? (b.slutMs - b.startMs) / 1000 : 0,
        tekst: s.tekst || '', ...(s.afsnit ? { afsnit: s.afsnit } : {}), ...(s.mangler ? { mangler: true } : {}),
      }));
      return {
        ...(del.filnavn ? { filnavn: del.filnavn } : {}),
        afbrudt: d > 0 && note.kilde !== 'filer',
        ...(Number.isFinite(t.varighedMs) ? { varighedSek: t.varighedMs / 1000 } : {}),
        bidder: bidListe,
      };
    });
    const alle = tilServer.flatMap((d) => d.bidder);
    // Intet ord nogen steder: "ingen tale" som før. Ellers blokeret, hvis Googles filter afviste det hele.
    if (!alle.some((b) => b.tekst.trim()) && alle.every((b) => b.mangler ? b.tom : true)) return { tekst: '' };
    if (alle.every((b) => b.mangler)) {
      // Kunne Google ikke bruge lyden, siges det; ellers var det filteret.
      const ulaeselig = Object.values(tilstand).some((t) => [...blade(t)].some((b) => b.svar?.ulaeselig));
      await advar('fejlet');
      throw Object.assign(new Error(ulaeselig ? 'kanIkkeBehandles' : 'blokeret'), { type: ulaeselig ? 'kanIkkeBehandles' : 'blokeret' });
    }
    // Først nu laves referatet: kunne lyden ikke læses, er det lyden, der fejlede (trin 2), ikke referatet.
    await fremdrift(id, 'laver');
    await advar(alle.some((b) => b.mangler && !b.tom) ? 'huller' : 'reddet');
    for (const d of tilServer) for (const b of d.bidder) delete b.tom;
    return sendReferat(
      { dele: tilServer, titel: note.titel, type: note.type, varighedMs: note.varighedMs, oprettet: note.oprettet, job: nyJobId() },
      bevis,
      undefined,
      { signal },
    );
  }

  /** Ét referat af teksterne via /referat. Intet lyd sendes. */
  async function lavReferat(note, tekster, bevis, signal) {
    const medTale = tekster.filter((x) => x.trim());
    if (!medTale.length) return { tekst: '' };
    return sendReferat(
      { tekster: medTale, titel: note.titel, type: note.type, varighedMs: note.varighedMs, oprettet: note.oprettet, job: nyJobId() },
      bevis,
      undefined,
      { signal },
    );
  }

  /** Hvor langt afsendelsen er: sender, laver (referatet) eller mailer. Vises på skærmen efter Send. */
  async function fremdrift(id, trin) {
    await opdaterTrygt(id, { fremdrift: trin });
    vedAendring(id);
  }

  async function eneAdgang(id, arbejde) {
    if (igang.has(id)) return;
    igang.add(id);
    try {
      await arbejde();
    } finally {
      igang.delete(id);
    }
  }

  const forloeb = {
    /** Noten, som den skal vises: med ændringer, der ikke kunne gemmes. */
    medUgemt(note) {
      if (!note || !ugemte.has(note.id)) return note;
      return { ...note, ...ugemte.get(note.id) };
    },

    behandl: (id) => eneAdgang(id, async () => {
      // Oprettes før alt andet, så Slet altid kan stoppe afsendelsen, også i de første millisekunder.
      const signal = nyAfbryder(id);
      try {
      const note = await lager.hentNote(id);
      if (!note || note.slettet || signal.aborted || !KAN_BEHANDLES.has(note.status)) return;
      // En lydfil, der ikke blev gemt færdig, er ikke hele filen. Den sendes aldrig.
      if (erHalvFil(note)) return;
      if (note.status === STATUS.OPTAGER) {
        const andetSted = await aktivAndetSted(id).catch(() => null);
        if (andetSted === true || (andetSted !== false && maaskeIGang(note, null))) return;
      }
      try {
        await skriv(id, { status: STATUS.SENDER, fejlType: undefined, fremdrift: 'sender' });
        vedAendring(id);
        if (signal.aborted) throw Object.assign(new Error('net'), { type: 'net' });
        const bevis = await login.hentBevis('api');
        if (signal.aborted) throw Object.assign(new Error('net'), { type: 'net' });
        // Flere dele, flere filer, en lang optagelse eller ukendt længde går i bidder. En note med gemte tekster
        // er (delvis) transskriberet og går altid den vej, så lyd, der allerede er betalt for, aldrig sendes igen.
        const viaDele = (note.dele ?? 1) > 1 || note.deltekster?.length > 0 || note.kilde === 'filer' || note.bidder !== undefined
          || note.varighedMs > bidder.delFraMs || (!Number.isFinite(note.varighedMs) && (note.bytes ?? 0) > UKENDT_LANG_BYTES);
        const sendHel = async (reserve, job) => sendLyd(await lager.hentLyd(id), note.mime, bevis, {
          titel: note.titel, type: note.type, varighedMs: note.varighedMs, oprettet: note.oprettet, ...(reserve ? { reserve: true } : {}), job,
        }, undefined, {
          vedSendt: () => fremdrift(id, 'laver'),
          // Kun til skærmen. Gemmes ikke.
          vedFremdrift: (sendt, ialt) => vedUpload(id, sendt, ialt),
          signal,
        });
        // Hele noten har et job-id, der gemmes, før lyden sendes (fejlen 17. dec. 2026: skærmen låste, og forbindelsen
        // blev lukket, mens serveren arbejdede). Prøv igen og de automatiske genforsøg henter først serverens svar på
        // jobbet; findes det ikke, eller var det en fejl, sendes lyden med et nyt job.
        let job = note.job;
        const helMedJob = async () => {
          for (let i = 0; ; i++) {
            try {
              if (job) {
                try {
                  return await hentJob(job, bevis, { signal });
                } catch (e) {
                  if (signal.aborted || (FORBINDELSE.has(e?.type) && !e.ukendtJob)) throw e;
                }
              }
              job = nyJobId();
              await lager.opdaterNote(id, { job });
              return await sendHel(false, job);
            } catch (e) {
              const plan = bidder.ventMs ?? VENT_MS;
              if (!HEL_VENTES_UD.has(e?.type) || i >= plan.length || signal.aborted) throw e;
              await vent(plan[i], signal);
              if (signal.aborted) throw e;
            }
          }
        };
        let svar = viaDele
          ? await behandlBidder(id, note, bevis, signal)
          // En tom tekst godtages aldrig som stilhed i første forsøg: den anden model prøver (som for en bid).
          : await helMedJob().then((s) => (erTomtSvar(s) && !signal.aborted ? sendHel(true, nyJobId()) : s)).catch(async (e) => {
            // Google kunne ikke bruge hele filen (fx 400 efter et opkald under optagelsen, 30. nov. 2026), eller
            // filteret afviste den. Lyden prøves i småbidder; bidderne gemmes, så Prøv igen aldrig sender hele filen igen.
            if (!PROEV_SMAA.has(e?.type) || signal.aborted) throw e;
            return behandlBidder(id, note, bevis, signal, { helFejlede: true });
          });
        if (!viaDele && svar.referatMangler && svar.tekst) {
          // Transskriptionen lykkedes, men referatet fejlede på serveren. Teksten gemmes, før referatet
          // prøves igen, så "Prøv igen" kun laver referatet.
          await lager.opdaterNote(id, { deltekster: [svar.tekst] });
          svar = await lavReferat(note, [svar.tekst], bevis, signal);
        }
        if (!svar.tekst) {
          await lager.opdaterNote(id, { status: STATUS.FEJL, fejlType: 'ingenTale' });
          return;
        }
        // Svaret er gemt på telefonen: jobbet hos serveren skal ikke hentes igen.
        const felter = { status: STATUS.TEKST_KLAR, tekst: svar.tekst, job: undefined };
        for (const k of ['titel', 'type', 'referat', 'pdf', 'filnavn', 'docx', 'docxFilnavn', 'emne', 'html', 'huller', 'mangler']) if (svar[k] !== undefined) felter[k] = svar[k];
        await lager.opdaterNote(id, felter);
      } catch (e) {
        // Kun Slet stopper en afsendelse. Fortrydes sletningen, skal beskeden ikke sige "Ingen forbindelse".
        await opdaterTrygt(id, { status: STATUS.FEJL, fejlType: signal.aborted ? 'stoppet' : fejlTypeFor(e, 'tjeneste') });
      }
      } finally {
        afbrydere.delete(id);
      }
    }),

    sendTilMig: (id) => eneAdgang(id, async () => {
      const note = await lager.hentNote(id);
      if (!note || note.slettet || note.status !== STATUS.TEKST_KLAR) return;
      const signal = nyAfbryder(id);
      try {
        await skriv(id, { status: STATUS.SENDER_MAIL, fejlType: undefined, fremdrift: 'mailer' });
        vedAendring(id);
        const bevis = await login.hentBevis('mail');
        if (signal.aborted) throw Object.assign(new Error('mailFejl'), { type: 'mailFejl' });
        await sendMail({ note, til: login.brugerMail(), bevis, signal });
      } catch (e) {
        if (e?.type === 'mailUkendt') {
          // Mailen kan være sendt. Brugeren tjekker indbakken i stedet for at få en dobbelt mail.
          await opdaterTrygt(id, { status: STATUS.TEKST_KLAR, maaskeSendt: true });
          return;
        }
        await opdaterTrygt(id, {
          status: STATUS.TEKST_KLAR,
          fejlType: ['login', 'mailAfvist'].includes(e?.type) ? e.type : e?.name === 'QuotaExceededError' ? 'plads' : 'mailFejl',
        });
        return;
      } finally {
        afbrydere.delete(id);
      }
      try {
        await markerSendt(id);
      } catch {
        // Noten står som sender-mail og får advarslen om mulig afsendelse ved næste start.
        // Indtil da vises den som sendt, for Microsoft har modtaget mailen. Lyden bliver liggende.
        huskUgemt(id, { status: STATUS.SENDT, sendt: nu(), fejlType: undefined, maaskeSendt: undefined, fremdrift: undefined });
      }
    }),

    /**
     * Sender en sendt notes referat og PDF igen fra telefonen. Intet AI-kald og intet kald til serveren.
     * sendt ændres ikke, så de 7 dage regnes fra første afsendelse.
     */
    sendIgen: (id) => eneAdgang(id, async () => {
      const note = await lager.hentNote(id);
      if (note?.status !== STATUS.SENDT || !note.pdf || note.slettet) return;
      try {
        const bevis = await login.hentBevis('mail');
        await sendMail({ note, til: login.brugerMail(), bevis });
      } catch (e) {
        // Mailen kan være sendt. Brugeren tjekker indbakken i stedet for at få en dobbelt mail.
        if (e?.type === 'mailUkendt') await opdaterTrygt(id, { maaskeSendt: true });
        else await opdaterTrygt(id, { fejlType: e?.type === 'login' ? 'login' : 'mailFejl' });
        return;
      }
      await opdaterTrygt(id, { sendtIgen: nu(), fejlType: undefined, maaskeSendt: undefined });
    }),

    /**
     * Efter login: sender noter, der stoppede, fordi login manglede. Brugeren havde allerede trykket Send.
     * En mail, der måske er sendt, sendes ikke igen af sig selv.
     */
    async sendVentende() {
      const venter = (n) => n?.fejlType === 'login' && !n.slettet && !n.maaskeSendt
        && [STATUS.FEJL, STATUS.TEKST_KLAR, STATUS.SENDT].includes(n.status);
      // Alle ryddes først. Så tager en anden fane dem ikke, og login-boksen vises ikke under afsendelsen.
      const mine = [];
      for (const { id } of (await lager.alleNoter()).filter(venter)) {
        const note = await lager.hentNote(id);
        if (!venter(note)) continue;
        await opdaterTrygt(id, { fejlType: undefined });
        mine.push(note);
      }
      for (const note of mine) {
        if (note.status === STATUS.FEJL) await forloeb.behandlOgSend(note.id);
        else if (note.status === STATUS.TEKST_KLAR) await forloeb.sendTilMig(note.id);
        else await forloeb.sendIgen(note.id);
      }
    },

    /** Laver referatet, hvis det mangler, og sender det derefter selv. Bruges også af Prøv igen. */
    async behandlOgSend(id) {
      await forloeb.behandl(id);
      const note = await lager.hentNote(id);
      // En mulig dobbelt mail skal brugeren selv tage stilling til.
      if (note?.status === STATUS.TEKST_KLAR && !note.maaskeSendt && !note.slettet) await forloeb.sendTilMig(id);
    },

    /** Gemmer navnet, før noget sendes, så det overlever netværksfejl og genforsøg. */
    async navngivOgSend(id, titel) {
      // Afkortes i hele tegn, så en emoji aldrig deles.
      const ren = [...String(titel || '').trim()].slice(0, 120).join('').trim();
      try {
        await skriv(id, { titel: ren, navngivet: true });
      } catch (e) {
        // Intet sendes uden navnet. Optagelsen er gemt og kan sendes, når der er plads.
        huskUgemt(id, { status: STATUS.FEJL, fejlType: fejlTypeFor(e, 'lager') });
        return;
      }
      await forloeb.behandlOgSend(id);
    },

    /**
     * Retter noter, der stod midt i noget, da appen blev lukket. Sender intet af sig selv.
     * aktiveAndetSted er låsene eller en funktion, der henter dem. Funktionen kaldes først, når
     * noterne er læst, så en optagelse, der starter imens, altid ses med sin lås.
     * Låsene er null, når de ikke kan ses. Så røres en frisk optagelse ikke.
     */
    async genoptag(aktiveAndetSted = new Set()) {
      await forloeb.ryd().catch(() => {});
      const vist = [];
      const noter = await lager.alleNoter();
      const aktive = typeof aktiveAndetSted === 'function' ? await aktiveAndetSted() : aktiveAndetSted;
      for (const note of noter) {
        // Slettet inden for Fortryd-tiden: vises ikke, og ryddes ved næste start.
        if (note.slettet) continue;
        // En optagelse, der stadig kører i en anden fane eller i den installerede app, er ikke vores.
        if (maaskeIGang(note, aktive)) continue;
        // En lydfil, der ikke blev gemt færdig: Filen ligger stadig, hvor brugeren valgte den.
        if (erHalvFil(note)) {
          await lager.sletNote(note.id).catch(() => {});
          continue;
        }
        try {
          // Lukket før første stykke blev gemt: Der er intet at gemme.
          if (note.status === STATUS.OPTAGER && (await lager.hentLyd(note.id)).size === 0) {
            await lager.sletNote(note.id);
            continue;
          }
        } catch {
          // Noten vises, så brugeren kan nå den, også når lageret svigter.
        }
        const rettet = efterGenstart(note);
        if (rettet !== note) await opdaterTrygt(note.id, rettet);
        vist.push(rettet);
      }
      return vist;
    },

    /** Brugeren har set mailen i indbakken efter en advarsel om mulig afsendelse. */
    async bekraeftSendt(id) {
      const note = await lager.hentNote(id);
      if (!note?.maaskeSendt) throw new Error('Kun noter med advarsel kan bekræftes');
      await markerSendt(id);
    },

    /** Sletter sendte noter, når opbevaringen er udløbet. Alt andet slettes aldrig automatisk. */
    async ryd() {
      let antal = 0;
      for (const note of await lager.alleNoter()) {
        const udloebet = note.status === STATUS.SENDT && Number.isFinite(note.sendt) && nu() - note.sendt >= OPBEVARING_MS;
        const slettet = Number.isFinite(note.slettet) && nu() - note.slettet >= FORTRYD_MS;
        if (!udloebet && !slettet) continue;
        await lager.sletNote(note.id);
        antal++;
      }
      return antal;
    },

    /**
     * Sletter en note, så den kan fortrydes i FORTRYD_MS. En afsendelse, der er i gang, stoppes straks,
     * og serveren stopper så sit arbejde og sletter lydfilen hos Google.
     */
    async slet(id) {
      afbrydere.get(id)?.abort();
      await lager.opdaterNote(id, { slettet: nu() });
    },

    async fortrydSlet(id) {
      await lager.opdaterNote(id, { slettet: undefined });
    },

    /** Sletter lyd, tekst, referat og PDF helt fra telefonen. Kun noter, der er markeret slettet. */
    async endeligSlet(id) {
      const note = await lager.hentNote(id);
      if (note?.slettet) await lager.sletNote(id);
    },
  };
  return forloeb;
}
