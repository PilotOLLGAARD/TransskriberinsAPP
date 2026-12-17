'use strict';

// Svar på et job (header x-job), som telefonen kan hente med GET /job/<id>, hvis forbindelsen blev lukket undervejs
// (fejlen 17. dec. 2026: skærmen låste, iOS lukkede forbindelsen efter ca. 48 s, og serveren stoppede midt i arbejdet).
// Kun i hukommelsen og kun kort: et færdigt svar slettes efter gemMs, og alt forsvinder, når serveren genstarter.
// Kun brugeren, der startede jobbet, kan hente det. Id'et er et tilfældigt UUID, som telefonen selv laver.

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const STANDARD = {
  // Så længe kan et færdigt svar hentes. Telefonen henter det, så snart appen er fremme igen.
  gemMs: 15 * 60 * 1000,
  // Så længe venter GET /job på, at et job bliver færdigt, før den svarer 202. Kort nok til, at ingen proxy lukker den.
  ventMs: 20 * 1000,
  // Højst så mange job og så mange bytes i hukommelsen. De ældste færdige slettes først.
  maksJobs: 100,
  maksBytes: 150 * 1024 * 1024,
};

/** Et gyldigt job-id (UUID med små bogstaver), ellers null. */
function laesJobId(vaerdi) {
  const id = String(vaerdi ?? '').trim().toLowerCase();
  return JOB_ID.test(id) ? id : null;
}

function lavJobs(valg = {}) {
  const { gemMs, ventMs, maksJobs, maksBytes } = { ...STANDARD, ...valg };
  // Map husker rækkefølgen, så de ældste kommer først.
  const jobs = new Map();
  let bytes = 0;

  function slet(id) {
    const job = jobs.get(id);
    if (!job) return;
    jobs.delete(id);
    clearTimeout(job.timer);
    if (job.svar) bytes -= Buffer.byteLength(job.svar.krop);
  }

  /** Over grænserne slettes de ældste færdige svar. Job, der kører, røres ikke. */
  function ryd() {
    for (const [id, job] of jobs) {
      if (jobs.size <= maksJobs && bytes <= maksBytes) return;
      if (job.svar) slet(id);
    }
  }

  /** Et nyt job for brugeren. Giver jobbet, som afslut() senere giver et svar. */
  function start(id, ejer) {
    let faerdig;
    const loefte = new Promise((ok) => { faerdig = ok; });
    const job = { ejer, svar: null, loefte, faerdig, timer: null };
    jobs.set(id, job);
    return job;
  }

  /** Gemmer svaret ({ status, krop }) og sletter det igen efter gemMs. */
  function afslut(id, svar) {
    const job = jobs.get(id);
    if (!job || job.svar) return;
    job.svar = svar;
    bytes += Buffer.byteLength(svar.krop);
    job.timer = setTimeout(() => slet(id), gemMs);
    job.timer.unref?.();
    job.faerdig(svar);
    ryd();
  }

  /** Jobbet, hvis det findes og tilhører brugeren. En anden brugers job findes ikke. */
  function find(id, ejer) {
    const job = jobs.get(id);
    return job && job.ejer === ejer ? job : null;
  }

  /** Svaret, når jobbet er færdigt inden for ventMs, ellers null. Stopper, når signal afbrydes. */
  async function vent(job, signal) {
    if (job.svar) return job.svar;
    let timer;
    let stop;
    try {
      return await Promise.race([
        job.loefte,
        new Promise((ok) => {
          timer = setTimeout(() => ok(null), ventMs);
          stop = () => ok(null);
          signal?.addEventListener('abort', stop, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (stop) signal?.removeEventListener('abort', stop);
    }
  }

  return { start, afslut, find, vent, findes: (id) => jobs.has(id), antal: () => jobs.size };
}

module.exports = { lavJobs, laesJobId };
