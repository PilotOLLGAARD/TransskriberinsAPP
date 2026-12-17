import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { BESKEDER, besked, lidtPlads } from '../js/beskeder.js';
import { FEJLTYPER } from '../js/transskribering.js';

const MAPPE = new URL('../js/', import.meta.url);
const KILDER = Object.fromEntries(readdirSync(MAPPE).filter((f) => f.endsWith('.js')).map((f) => [f, readFileSync(new URL(f, MAPPE), 'utf8')]));

// Fejl, der ikke vises med deres eget navn: mailUkendt vises som advarslen om mulig dobbelt mail.
const VISES_SOM = { mailUkendt: 'maaskeSendt' };

/** Alle fejltyper, appen kan få: fundet i koden, så en ny type uden tekst får testen til at fejle. */
function alleFejltyper() {
  const typer = new Set(Object.values(FEJLTYPER));
  const moenstre = [
    /new SendFejl\('(\w+)'\)/g,
    /new OptageFejl\(\s*'(\w+)'\s*\)/g,
    /new LydfilFejl\('(\w+)'\)/g,
    /\{ ok: false, fejl: '(\w+)' \}/g,
    /new OptageFejl\([^)]*\? '(\w+)' : '(\w+)'\)/g,
    /fejlType: '(\w+)'/g,
    /fejlTypeFor\([^,]+, '(\w+)'\)/g,
    /Object\.assign\(new Error\('\w+'\), \{ type: '(\w+)' \}\)/g,
    /this\.type = '(\w+)'/g,
    /visFejl\('(\w+)'\)/g,
    /e\?\.type \|\| '(\w+)'/g,
    /\? '(plads\w*)' :/g,
    /onLine === false \? '(\w+)' : '(\w+)'/g,
  ];
  for (const kilde of Object.values(KILDER)) {
    for (const m of moenstre) for (const fund of kilde.matchAll(m)) for (const t of fund.slice(1)) if (t) typer.add(t);
  }
  // Optagerens afslutninger vises via AFSLUT_BESKEDER i app.js.
  const afslut = KILDER['app.js'].match(/const AFSLUT_BESKEDER = \{([^}]*)\}/)[1];
  for (const [, noegle] of afslut.matchAll(/:\s*'(\w+)'/g)) typer.add(noegle);
  return typer;
}

test('fundet de kendte fejltyper i koden', () => {
  const typer = alleFejltyper();
  for (const t of ['net', 'forbindelse', 'login', 'adgang', 'tjeneste', 'kanIkkeBehandles', 'ingenTale', 'mailFejl', 'mailUkendt',
    'mikrofonNaegtet', 'kanIkkeOptage', 'ingenFlereDele', 'plads', 'pladsTom', 'pladsMangler', 'lagerTom', 'maksNaaet', 'tomOptagelse', 'afbrudt',
    'ikkeLydfil', 'forStorFil', 'filKanIkkeLaeses', 'wavKodning']) {
    assert.ok(typer.has(t), `${t} blev ikke fundet`);
  }
});

test('hver fejltype, appen kan få, har en dansk tekst', () => {
  for (const type of alleFejltyper()) {
    const noegle = VISES_SOM[type] ?? type;
    assert.equal(typeof BESKEDER[noegle], 'string', `Ingen tekst til fejltypen ${type}`);
    assert.ok(BESKEDER[noegle].trim().length > 10, `Tom tekst til fejltypen ${type}`);
  }
});

test('ingen besked er tom eller engelsk', () => {
  const engelsk = /\b(the|error|failed|failure|network|please|try|again|undefined|null|NaN|object|quota|exceeded|abort(ed)?|unknown|storage)\b/i;
  for (const [noegle, tekst] of Object.entries(BESKEDER)) {
    assert.ok(tekst.trim().length > 10, `${noegle} er tom`);
    assert.doesNotMatch(tekst, engelsk, `${noegle} ser engelsk ud: ${tekst}`);
    assert.match(tekst, /\b(er|ikke|du|og|det|kan|prøv|optagelsen|telefonen)\b/i, `${noegle} ser ikke dansk ud: ${tekst}`);
  }
});

test('besked giver aldrig en tom tekst, heller ikke for en ukendt fejltype', () => {
  assert.equal(besked('net'), BESKEDER.net);
  assert.equal(besked('findesIkke'), BESKEDER.tjeneste);
  assert.equal(besked(undefined), BESKEDER.tjeneste);
  assert.equal(besked('findesIkke', 'kanIkkeOptage'), BESKEDER.kanIkkeOptage);
  assert.equal(besked('toString'), BESKEDER.tjeneste);
  assert.equal(besked('mailUkendt'), BESKEDER.maaskeSendt);
});

test('dagsgrænsen hos Google har en dansk besked, der siger, at optagelsen er gemt', () => {
  assert.match(BESKEDER.kvote, /gemt/);
  assert.match(BESKEDER.kvote, /i morgen/);
});

test('en lydfil over 4 timer får en dansk besked om at dele den op', () => {
  assert.equal(BESKEDER.forLang, 'Lydfilen er længere end 4 timer. Del den op i en anden app, og upload delene sammen.');
  // lydfil.js giver forLang (fil over 4 timer) og forLangFormat i samme udtryk.
  assert.match(KILDER['lydfil.js'], /klippes \? 'forLang' : 'forLangFormat'/);
});

test('teksterne siger, hvad der skete, i korte sætninger uden tankestreg', () => {
  assert.equal(BESKEDER.tjeneste, 'Det lykkedes ikke at lave referatet. Optagelsen er gemt. Prøv igen.');
  assert.equal(BESKEDER.afbrudt, 'Optagelsen blev afbrudt. Det optagede er gemt. Vil du fortsætte?');
  for (const [noegle, tekst] of Object.entries(BESKEDER)) assert.ok(!tekst.includes('—'), `${noegle}: ${tekst}`);
});

test('beskederne om lange optagelser og flere filer', () => {
  assert.equal(BESKEDER.snartSlut, 'Optagelsen stopper om 5 minutter.');
  assert.equal(BESKEDER.skaerm, 'Skærmen kan slukke af sig selv, og så stopper optagelsen. Slå automatisk skærmlås fra under lange møder.');
  assert.equal(BESKEDER.lang, 'Optagelsen har kørt i 2 timer. Sæt gerne telefonen til opladning.');
  assert.equal(BESKEDER.maksNaaet, 'Optagelsen stoppede efter 4 timer. Det indtalte er gemt.');
  assert.equal(BESKEDER.maksNaaetKort, 'Optagelsen stoppede efter 59 minutter. Det indtalte er gemt.');
  assert.equal(BESKEDER.forLang, 'Lydfilen er længere end 4 timer. Del den op i en anden app, og upload delene sammen.');
  assert.equal(BESKEDER.forLangFormat, 'Lydfiler i dette format kan højst være 2½ time. Gem optagelsen som m4a eller mp3, og prøv igen.');
  assert.equal(BESKEDER.wavKodning, 'Lydfilen er gemt i en slags wav, som ikke kan bruges. Gem den som m4a, mp3 eller almindelig wav, og prøv igen. Kontakt Rasmus Winther på rw@ollgaard.dk, hvis du ikke kan.');
  assert.equal(BESKEDER.forMangeFiler, 'Du kan højst vælge 10 lydfiler ad gangen.');
  assert.equal(BESKEDER.samletForLang, 'Lydfilerne er tilsammen længere end 4 timer.');
  // Konkret grund og Prøv igen (fejlen 30. nov. 2026 stod uden knap og uden grund).
  assert.equal(BESKEDER.kanIkkeBehandles, 'Google kunne ikke læse lyden. Optagelsen er gemt på telefonen. Tryk Prøv igen. Kontakt Rasmus Winther på rw@ollgaard.dk, hvis det sker igen.');
  assert.equal(BESKEDER.blokeret, 'Googles filter afviste lyden. Optagelsen er gemt på telefonen. Tryk Prøv igen. Kontakt Rasmus Winther på rw@ollgaard.dk, hvis det sker igen.');
  assert.equal(lidtPlads(42), 'Telefonen har kun plads til ca. 42 minutters optagelse. Slet gamle filer, hvis mødet bliver langt.');
});

test('én supportkontakt: beskeder, appen og vejledningen sender aldrig til IT', () => {
  const KONTAKT = 'Kontakt Rasmus Winther på rw@ollgaard.dk';
  for (const [n, t] of Object.entries(BESKEDER)) {
    if (typeof t === 'string') assert.doesNotMatch(t, /kontakt IT/i, n);
  }
  assert.ok(BESKEDER.adgang.includes(KONTAKT), 'adgang');
  assert.ok(BESKEDER.kanIkkeBehandles.includes(KONTAKT), 'kanIkkeBehandles');
  assert.ok(BESKEDER.blokeret.includes(KONTAKT), 'blokeret');
  for (const [f, kilde] of Object.entries(KILDER)) assert.doesNotMatch(kilde, /kontakt IT/i, f);
  assert.ok(KILDER['app.js'].includes(KONTAKT), 'Information i appen');
  const vejledning = readFileSync(new URL('../../docs/vejledning-medarbejdere.md', import.meta.url), 'utf8');
  assert.doesNotMatch(vejledning, /kontakt IT/i, 'vejledningen');
  assert.ok(vejledning.includes(KONTAKT), 'vejledningen nævner kontakten');
});

test('nye beskeder: stoppet, forLangUdelt og mailAfvist er forståelige og siger, hvad der er gemt', () => {
  assert.match(besked('stoppet'), /afbrudt.*Optagelsen er gemt.*Prøv igen/s);
  assert.doesNotMatch(besked('stoppet'), /forbindelse|net/i);
  assert.match(besked('forLangUdelt'), /2½ time/);
  assert.doesNotMatch(besked('forLangUdelt'), /4 timer/);
  assert.match(besked('forLangUdelt'), /gemt på telefonen/);
  assert.match(besked('forLangUdelt'), /rw@ollgaard\.dk/);
  assert.match(besked('mailAfvist'), /Microsoft/);
  assert.match(besked('mailAfvist'), /Referatet er gemt/);
  assert.match(besked('mailAfvist'), /rw@ollgaard\.dk/);
});

test('en afbrudt forbindelse siger ikke "Ingen forbindelse" (fejlen 17. dec. 2026)', () => {
  assert.doesNotMatch(besked('forbindelse'), /Ingen forbindelse/);
  assert.match(besked('forbindelse'), /afbrudt/);
  assert.match(besked('forbindelse'), /gemt/);
});
