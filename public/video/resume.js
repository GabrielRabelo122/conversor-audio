// Cortes pela metade: o que foi pedido e o que já ficou pronto, para continuar depois de fechar a página.
const KEY = 'comunicacao-conviva:retomar';

export function savedRun() {
  try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; }
}

export function forgetRun() {
  try { localStorage.removeItem(KEY); } catch { /* modo privado */ }
}

const file = (s) => s && { name: s.file.name, size: s.file.size, link: s.link || null };
export const sameFile = (a, f) => !!a && !!f && a.name === f.name && a.size === f.size;

export const isDone = (c) => !!c.versions?.every((v) => c.kept?.[v]);

/** Guarda o andamento. Com tudo pronto, não há o que retomar. */
export function saveRun(r, j) {
  if (r.cuts.every(isDone)) return forgetRun();
  const cuts = r.cuts.map(({ start, end, title, words, captions, note, versions, kept }) => ({ start, end, title, words, captions, note, versions, kept }));
  try {
    localStorage.setItem(KEY, JSON.stringify({ video: file(j.video), sound: file(j.sound), sync: j.sync || null, o: r.o, mute: !!r.mute, seen: r.seen, cuts }));
  } catch { /* modo privado ou sem espaço */ }
}
