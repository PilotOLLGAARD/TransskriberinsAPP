import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lavVaagen } from '../js/vaagen.js';

function falskLaas() {
  const l = new EventTarget();
  l.released = false;
  l.release = async () => { l.released = true; l.dispatchEvent(new Event('release')); };
  return l;
}

function opsaet({ synlig = true, fejl = false } = {}) {
  const laase = [];
  let erSynlig = synlig;
  const vaagen = lavVaagen({
    anmod: async () => { if (fejl) throw new DOMException('nej', 'NotAllowedError'); const l = falskLaas(); laase.push(l); return l; },
    synlig: () => erSynlig,
  });
  return { vaagen, laase, saetSynlig: (v) => { erSynlig = v; } };
}

test('tager skærmlåsen én gang, mens der sendes, og slipper den bagefter', async () => {
  const { vaagen, laase } = opsaet();
  await vaagen.saet(true);
  await vaagen.saet(true);
  assert.equal(laase.length, 1);
  assert.equal(vaagen.holder(), true);
  await vaagen.saet(false);
  assert.equal(laase[0].released, true);
  assert.equal(vaagen.holder(), false);
});

test('slipper telefonen låsen (appen skjult), tages den igen, når appen kommer frem', async () => {
  const { vaagen, laase, saetSynlig } = opsaet();
  await vaagen.saet(true);
  saetSynlig(false);
  await laase[0].release();
  await vaagen.igen();
  assert.equal(laase.length, 1, 'ikke mens appen er skjult');
  saetSynlig(true);
  await vaagen.igen();
  assert.equal(laase.length, 2);
  assert.equal(vaagen.holder(), true);
});

test('tages ikke igen, når intet sendes', async () => {
  const { vaagen, laase } = opsaet();
  await vaagen.igen();
  assert.equal(laase.length, 0);
});

test('en skærmlås, der afvises (eller ikke findes), giver ingen fejl', async () => {
  const { vaagen } = opsaet({ fejl: true });
  await vaagen.saet(true);
  assert.equal(vaagen.holder(), false);
  const uden = lavVaagen({ anmod: () => navigator.wakeLock.request('screen'), synlig: () => true });
  await uden.saet(true);
  assert.equal(uden.holder(), false);
});

test('er afsendelsen slut, før låsen kom, slippes den straks', async () => {
  let giv;
  const l = falskLaas();
  const vaagen = lavVaagen({ anmod: () => new Promise((ok) => { giv = () => ok(l); }), synlig: () => true });
  const p = vaagen.saet(true);
  await vaagen.saet(false);
  giv();
  await p;
  assert.equal(l.released, true);
  assert.equal(vaagen.holder(), false);
});
