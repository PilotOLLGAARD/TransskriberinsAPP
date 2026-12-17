import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// Kollegernes ældre iPhones med hjemknap (6s, 7 og første SE) kan højst få iOS 15.8. Appen skal virke fra Safari 15.4.
// Disse funktioner kom senere og må kun bruges bag en kontrol (som tidsgraense og kombinerSignaler i transskribering.js).
const NYERE = [
  [/AbortSignal\.timeout\(/, 'AbortSignal.timeout (Safari 16): brug tidsgraense'],
  [/AbortSignal\.any\(/, 'AbortSignal.any (Safari 17.4): brug kombinerSignaler'],
  [/\.(toSorted|toReversed|toSpliced)\(/, 'toSorted/toReversed/toSpliced (Safari 16)'],
  [/Object\.groupBy|Map\.groupBy/, 'groupBy (Safari 17.4)'],
  [/Promise\.withResolvers/, 'Promise.withResolvers (Safari 17.4)'],
  [/Array\.fromAsync/, 'Array.fromAsync (Safari 16.4)'],
  [/CompressionStream|DecompressionStream/, 'CompressionStream (Safari 16.4)'],
  [/OffscreenCanvas/, 'OffscreenCanvas (Safari 16.4)'],
  [/\(\?<[=!]/, 'lookbehind i regulære udtryk (Safari 16.4)'],
];
const VAGT = /typeof AbortSignal\.(timeout|any) === 'function'|AbortSignal\.(timeout|any)\(.*\)\s*;?\s*$/;

const filer = ['../js/', '../'].flatMap((m) => readdirSync(new URL(m, import.meta.url))
  .filter((f) => f.endsWith('.js'))
  .map((f) => new URL(m + f, import.meta.url)));

test('appen bruger ingen browserfunktioner, som iOS 15.4 ikke har, uden en kontrol', () => {
  const fund = [];
  for (const fil of filer) {
    const linjer = readFileSync(fil, 'utf8').split('\n');
    linjer.forEach((linje, i) => {
      if (/^\s*(\/\/|\*)/.test(linje)) return;
      for (const [moenster, navn] of NYERE) {
        if (!moenster.test(linje)) continue;
        // Kun tilladt i selve reserve-funktionen, lige efter kontrollen.
        const foer = linjer.slice(Math.max(0, i - 1), i + 1).join('\n');
        if (VAGT.test(foer) && /typeof AbortSignal/.test(foer)) continue;
        fund.push(`${fil.pathname.split('/app/')[1]}:${i + 1} ${navn}`);
      }
    });
  }
  assert.deepEqual(fund, []);
});
