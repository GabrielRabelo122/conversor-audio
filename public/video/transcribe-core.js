// Transcrição em partes de 2 min, com sobreposição, para mostrar progresso e não estourar memória.
// asrPiece(Float32Array) -> [{start,end,text}] com tempos relativos ao início da parte.
// Não depende do navegador: os testes passam uma função falsa no lugar do Whisper.

export const SAMPLE_RATE = 16000;

/**
 * Até onde ouvir depois de um corte. O Whisper trabalha em janelas de 30 s que andam de 20 em 20:
 * passar um segundo de uma janela custa uma passada inteira a mais. Por isso a folga para terminar a
 * frase (até `look` s) encolhe, nunca abaixo de `minLook`, quando isso evita a passada extra.
 * `limit` é o teto (fim do vídeo ou começo do próximo corte).
 */
export function listenEnd(start, end, limit, { look = 8, minLook = 3 } = {}) {
  const want = Math.min(limit, end + look);
  const least = Math.min(limit, end + minLook);
  const extra = Math.max(0, Math.ceil((least - start - 30) / 20)); // janelas além da primeira
  return Math.min(want, Math.max(least, start + 30 + 20 * extra - 0.2));
}

function toFloat(x) {
  // cópia própria: o worker recebe o buffer por transferência, e um subarray transferido
  // desanexaria o array inteiro
  if (x instanceof Float32Array) return x.slice();
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = x[i] / 32768;
  return out;
}

/**
 * pcm: Int16Array ou Float32Array mono a 16 kHz.
 * Devolve segmentos { start, end, text } em segundos, na linha do tempo de pcm.
 */
export async function transcribeAudio(pcm, { asrPiece, pieceSec = 120, overlapSec = 4, sr = SAMPLE_RATE, onProgress, shouldStop } = {}) {
  if (typeof asrPiece !== 'function') throw new Error('transcribeAudio: falta asrPiece');
  const total = pcm.length / sr;
  if (!(total > 0)) return [];
  const n = Math.ceil(total / pieceSec);
  const segs = [];
  let lastEnd = -Infinity;
  for (let k = 0; k < n; k++) {
    if (shouldStop?.()) throw new Error('Transcrição cancelada.');
    const a = Math.round(k * pieceSec * sr);
    const b = Math.min(pcm.length, Math.round(((k + 1) * pieceSec + overlapSec) * sr));
    const out = await asrPiece(toFloat(pcm.subarray(a, b)));
    const base = k * pieceSec;
    for (const s of out || []) {
      const start = s.start + base;
      const end = Math.max(start, s.end + base);
      // o que começa na sobreposição é tratado pela parte seguinte
      if (start >= base + pieceSec) continue;
      // evita repetir uma frase que caiu na fronteira entre duas partes
      if (start < lastEnd - 0.2) continue;
      const text = (s.text || '').trim();
      if (!text) continue;
      segs.push({ start, end, text });
      lastEnd = end;
    }
    onProgress?.((k + 1) / n);
  }
  return segs;
}
