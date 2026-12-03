// Holder skærmen tændt, mens et referat sendes, så en telefon, der ligger på bordet, ikke låser af sig selv og
// stopper afsendelsen. Telefonen slipper låsen, når appen skjules; den tages igen, når appen kommer frem.
// Kaster aldrig: uden skærmlås (eller hvis telefonen siger nej) sendes der som før.

export function lavVaagen({
  anmod = () => navigator.wakeLock.request('screen'),
  synlig = () => document.visibilityState === 'visible',
} = {}) {
  let laas = null;
  let vil = false;
  let anmoder = false;

  const holder = () => Boolean(laas) && !laas.released;

  async function tag() {
    if (!vil || anmoder || holder()) return;
    try {
      if (!synlig()) return;
      anmoder = true;
      const ny = await anmod();
      if (!vil) {
        // Afsendelsen blev færdig, mens der ventedes på låsen.
        await Promise.resolve(ny?.release?.()).catch(() => {});
        return;
      }
      laas = ny;
      ny?.addEventListener?.('release', () => { if (laas === ny) laas = null; });
    } catch {
      // Ingen skærmlås. Afsendelsen fortsætter som før.
    } finally {
      anmoder = false;
    }
  }

  return {
    /** skal: om noget sendes lige nu. Tager eller slipper låsen efter behov. */
    async saet(skal) {
      vil = Boolean(skal);
      if (vil) return tag();
      const gammel = laas;
      laas = null;
      if (gammel) await Promise.resolve(gammel.release?.()).catch(() => {});
    },
    /** Appen er kommet frem igen: tag låsen, hvis der stadig sendes. */
    igen: () => tag(),
    holder,
  };
}
