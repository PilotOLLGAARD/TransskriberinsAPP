import { test } from 'node:test';
import assert from 'node:assert/strict';
import { anslaaetSek, tilbageTekst } from '../js/ventetid.js';

const MIN = 60000;

// Målt 2. dec. 2026 (testbænken, uden telefonens upload): 5 min. 25 s, 20 min. 60 s, 60 min. 102-149 s, 3 timer ca. 250 s.
test('anslået tid følger målingerne (inkl. upload på ca. 10 Mbit/s)', () => {
  const fem = anslaaetSek({ varighedMs: 5 * MIN, bytes: 4.4e6 });
  assert.ok(fem >= 25 && fem <= 45, String(fem));
  const tyve = anslaaetSek({ varighedMs: 20 * MIN, bytes: 18e6 });
  assert.ok(tyve >= 60 && tyve <= 95, String(tyve));
  const time = anslaaetSek({ varighedMs: 60 * MIN, bytes: 55e6 });
  assert.ok(time >= 100 && time <= 170, String(time));
  const tre = anslaaetSek({ varighedMs: 180 * MIN, bytes: 170e6 });
  assert.ok(tre >= 250 && tre <= 420, String(tre));
});

test('uden kendt størrelse regnes med telefonens optagelse (ca. 210 kbit/s)', () => {
  assert.equal(anslaaetSek({ varighedMs: 20 * MIN }), anslaaetSek({ varighedMs: 20 * MIN, bytes: 20 * 60 * 26250 }));
});

test('ukendt længde giver intet skøn', () => {
  assert.equal(anslaaetSek({}), null);
  assert.equal(anslaaetSek({ varighedMs: NaN }), null);
});

test('tilbage: under et minut, ca. 1 minut, ca. n minutter', () => {
  assert.equal(tilbageTekst(10), 'Under 1 minut tilbage');
  assert.equal(tilbageTekst(49), 'Under 1 minut tilbage');
  assert.equal(tilbageTekst(70), 'Ca. 1 minut tilbage');
  assert.equal(tilbageTekst(150), 'Ca. 3 minutter tilbage');
});

test('tager det længere end anslået, siges det ærligt', () => {
  assert.equal(tilbageTekst(0), 'Under 1 minut tilbage');
  assert.equal(tilbageTekst(-30), 'Det tager lidt længere end ventet');
});

test('intet skøn giver ingen tid', () => {
  assert.equal(tilbageTekst(null), null);
});
