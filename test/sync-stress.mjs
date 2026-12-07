import { alignAudio } from '../public/video/sync-core.js';
import { fakeSpeech, cameraTake, toInt16 } from './video-helpers.js';

const SR = 8000;
function run(name, src, ref, expectOffset) {
  const t0 = Date.now();
  try {
    const r = alignAudio(toInt16(src), toInt16(ref));
    const err = expectOffset == null ? null : Math.abs(r.offsetSec - expectOffset) * 1000;
    const verdict = expectOffset == null
      ? (r.confidence === 'baixa' ? 'OK (recusou)' : 'FALSO POSITIVO ' + r.confidence)
      : (err < 50 && r.confidence !== 'baixa' ? 'OK' : 'FALHOU');
    console.log(`${name.padEnd(34)} conf=${r.confidence.padEnd(6)} offset=${r.offsetSec.toFixed(3)} erro=${err == null ? '-' : err.toFixed(1) + 'ms'} deriva=${r.driftMs.toFixed(0)}ms ${verdict} (${Date.now() - t0}ms)`);
  } catch (e) { console.log(name, 'ERRO', e.message); }
}

const good = fakeSpeech(3600, 11); // 1 hora de "mesa"
// cenários: [início do vídeo no áudio bom, duração, opções]
run('ideal, 5 min', good.slice(0), cameraTake(good, 1000, 300, { noise: 0.02, gain: 0.5 }), 1000);
run('câmera muito ruidosa, 5 min', good, cameraTake(good, 1000, 300, { noise: 0.3, gain: 0.3 }), 1000);
run('câmera baixa e abafada, 5 min', good, cameraTake(good, 1000, 300, { noise: 0.1, gain: 0.08 }), 1000);
run('deriva 100 ms em 5 min', good, cameraTake(good, 1000, 300, { noise: 0.05, gain: 0.4, rate: 1.00033 }), 1000);
run('vídeo curto, 20 s', good, cameraTake(good, 2500, 20, { noise: 0.05, gain: 0.4 }), 2500);
run('perto do fim da mesa, 4 min', good, cameraTake(good, 3300, 240, { noise: 0.05, gain: 0.4 }), 3300);
// negativo: áudio do vídeo é de outra gravação (não está na mesa)
run('NEGATIVO: outra gravação', good, fakeSpeech(300, 999), null);
run('NEGATIVO: ruído branco', good, Float64Array.from({ length: 300 * SR }, (_, i) => (Math.sin(i * 12.9898) * 43758.5453 % 1) * 0.5), null);
