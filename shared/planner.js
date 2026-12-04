// Planejamento de conversão: escolhe codec, taxa, canais e taxa de amostragem.
// Módulo puro (sem I/O), usado pelo servidor (autoritativo) e pelo navegador (estimativas ao vivo).

export const MB = 1_000_000; // megabyte decimal, o mesmo critério de macOS e de taxas de bits

const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];

export const FORMATS = {
  mp3: {
    key: 'mp3', label: 'MP3', ext: 'mp3', encoder: 'libmp3lame', muxer: 'mp3', lossless: false,
    minKbps: 32, maxKbps: 320, maxChannels: 2, overhead: 0.01, monoBelowKbps: 80,
    steps: [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
    sampleRates: [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000],
    coverArt: true, tags: true,
  },
  m4a: {
    key: 'm4a', label: 'M4A', ext: 'm4a', encoder: 'aac', muxer: 'ipod', lossless: false,
    minKbps: 32, maxKbps: 256, maxChannels: 2, overhead: 0.01, monoBelowKbps: 80,
    sampleRates: AAC_RATES, coverArt: true, tags: true,
  },
  aac: {
    key: 'aac', label: 'AAC', ext: 'aac', encoder: 'aac', muxer: 'adts', lossless: false,
    minKbps: 32, maxKbps: 256, maxChannels: 2, overhead: 0.01, monoBelowKbps: 80,
    sampleRates: AAC_RATES, coverArt: false, tags: false,
  },
  ogg: {
    key: 'ogg', label: 'OGG', ext: 'ogg', encoder: 'libvorbis', muxer: 'ogg', lossless: false,
    minKbps: 32, maxKbps: 320, maxChannels: 2, overhead: 0.02, monoBelowKbps: 72,
    coverArt: false, tags: true,
  },
  opus: {
    key: 'opus', label: 'Opus', ext: 'opus', encoder: 'libopus', muxer: 'ogg', lossless: false,
    minKbps: 6, maxKbps: 256, maxChannels: 2, overhead: 0.02, monoBelowKbps: 40,
    fixedRate: 48000, // Opus opera internamente a 48 kHz
    coverArt: false, tags: true,
  },
  flac: {
    key: 'flac', label: 'FLAC', ext: 'flac', encoder: 'flac', muxer: 'flac', lossless: true,
    maxChannels: 8, coverArt: true, tags: true,
  },
  wav: {
    key: 'wav', label: 'WAV', ext: 'wav', encoder: 'pcm', muxer: 'wav', lossless: true,
    maxChannels: 8, coverArt: false, tags: true,
  },
};

// Presets de qualidade (taxa em kbps para cada codec com perda).
export const QUALITIES = {
  max: { label: 'Máxima qualidade', lossy: { mp3: 320, m4a: 256, aac: 256, ogg: 320, opus: 256 } },
  balanced: { label: 'Equilibrado', lossy: { mp3: 192, m4a: 160, aac: 160, ogg: 192, opus: 128 } },
  compact: { label: 'Alta compressão', lossy: { mp3: 96, m4a: 96, aac: 96, ogg: 96, opus: 64 } },
  custom: { label: 'Personalizado', lossy: {} },
};

const CONTAINER_BYTES = 8192; // folga para cabeçalhos e páginas do contêiner
const SAFETY = 0.99;          // margem sobre a meta, absorve variações de codificação
const FLAC_RATIO = 0.6;       // estimativa de compressão do FLAC sobre PCM

export function pickSampleRate(f, sourceRate) {
  if (f.fixedRate) return f.fixedRate;
  if (!sourceRate) return undefined;
  if (!f.sampleRates || f.sampleRates.includes(sourceRate)) return sourceRate;
  const lower = f.sampleRates.filter((r) => r <= sourceRate);
  return lower.length ? Math.max(...lower) : Math.min(...f.sampleRates);
}

// Escolhe a taxa válida imediatamente abaixo do valor pedido (MP3 aceita só passos fixos).
export function quantizeKbps(f, kbps) {
  if (f.steps) {
    const ok = f.steps.filter((s) => s <= kbps && s >= f.minKbps);
    return ok.length ? Math.max(...ok) : f.minKbps;
  }
  return Math.max(f.minKbps, Math.floor(kbps));
}

export function bytesToMB(bytes) {
  return bytes / MB;
}

// Calcula o plano completo de conversão.
// input: { format, quality, customKbps, targetBytes, duration, sourceKbps, sourceChannels,
//          sourceSampleRate, sourceBitDepth, sourceLossless, coverBytes, keepMetadata }
export function planConversion(input) {
  const f = FORMATS[input.format];
  if (!f) throw new Error(`Formato desconhecido: ${input.format}`);

  const duration = Number(input.duration) || 0;
  const targetBytes = input.targetBytes > 0 ? Math.round(input.targetBytes) : null;
  const notes = [];
  const srcCh = Math.max(1, Math.round(input.sourceChannels || 2));
  const keepMetadata = !!input.keepMetadata;
  const keepCover = keepMetadata && f.coverArt && (input.coverBytes || 0) > 0;
  const keepTags = keepMetadata && f.tags;
  const metaBytes = (keepCover ? input.coverBytes : 0) + (keepTags ? 4096 : 0);
  const sourceRate = input.sourceSampleRate || undefined;
  const sampleRate = pickSampleRate(f, sourceRate);
  const sourceLossless = !!input.sourceLossless;
  const sourceKbps = !sourceLossless && input.sourceKbps > 0 ? input.sourceKbps : null;

  if (duration <= 0 && targetBytes) {
    throw new Error('Não é possível aplicar tamanho alvo: duração desconhecida.');
  }

  const base = {
    format: f.key, label: f.label, ext: f.ext, muxer: f.muxer, encoder: f.encoder,
    lossless: f.lossless, keepMetadata, keepCover, keepTags, sampleRate, targetBytes,
    mode: targetBytes ? 'target' : 'quality', quality: targetBytes ? null : (input.quality || 'balanced'),
  };

  if (srcCh > 2 && !f.lossless) {
    notes.push({ level: 'info', text: 'Áudio multicanal será convertido para estéreo.' });
  }

  if (f.lossless) {
    const channels = Math.min(srcCh, f.maxChannels);
    const depth = input.sourceBitDepth >= 24 ? 24 : 16;
    const pcmBytes = duration * (sampleRate || 44100) * channels * (depth / 8) + 44;
    const estimatedBytes = Math.round(f.key === 'flac' ? pcmBytes * FLAC_RATIO : pcmBytes);
    const pcmCodec = depth === 24 ? 'pcm_s24le' : 'pcm_s16le';
    let targetMet = null;
    if (targetBytes) {
      targetMet = estimatedBytes <= targetBytes;
      notes.push({
        level: 'warn',
        text: `${f.label} é sem perda e não controla o tamanho. Tamanho estimado: ${fmtMB(estimatedBytes)}. Para a meta de ${fmtMB(targetBytes)}, use um formato compactado.`,
      });
    }
    if (sourceKbps) {
      notes.push({
        level: 'info',
        text: `O original é compactado; a saída ${f.label} sem perda tende a ser maior que a origem.`,
      });
    }
    return {
      ...base, channels, bitDepth: depth, pcmCodec, bitrateKbps: null,
      estimatedBytes, approximate: f.key === 'flac', targetMet, notes,
    };
  }

  // Formatos com perda
  const ceiling = sourceKbps
    ? Math.min(f.maxKbps, Math.ceil(sourceKbps * 1.02))
    : f.maxKbps;
  const ceilingCause = sourceKbps && sourceKbps * 1.02 < f.maxKbps ? 'source' : 'codec';
  const channelsBase = Math.min(srcCh, f.maxChannels, 2);
  let kbps;
  let channels = channelsBase;
  let targetMet = null;

  if (targetBytes) {
    const usable = Math.max(0, targetBytes - metaBytes - CONTAINER_BYTES);
    const budget = ((usable * 8) / duration / 1000 / (1 + f.overhead)) * SAFETY;

    if (channels > 1 && budget < f.monoBelowKbps) {
      channels = 1;
      notes.push({
        level: 'info',
        text: 'Em taxas baixas, o áudio foi convertido para mono: a clareza fica melhor do que em estéreo com a mesma taxa.',
      });
    }

    if (budget > ceiling) {
      kbps = ceiling;
      notes.push({
        level: 'info',
        text: ceilingCause === 'source'
          ? `O arquivo já cabe na meta. A taxa foi mantida em ${Math.round(sourceKbps)} kbps, a da origem: mais que isso não melhoraria o som.`
          : `O arquivo já cabe na meta. A taxa foi limitada a ${ceiling} kbps, o máximo do ${f.label}.`,
      });
    } else if (budget < f.minKbps) {
      kbps = f.minKbps;
      const est = estimateLossy(f, kbps, duration, metaBytes);
      notes.push({
        level: 'warn',
        text: `Não é possível chegar a ${fmtMB(targetBytes)} com ${f.label}: a taxa mínima (${f.minKbps} kbps) gera ${fmtMB(est)}.${f.key === 'opus' ? '' : ' O Opus atinge taxas menores com melhor qualidade.'}`,
      });
    } else {
      kbps = budget;
    }
    kbps = quantizeKbps(f, kbps);
  } else if (input.quality === 'custom') {
    kbps = quantizeKbps(f, clamp(Math.round(input.customKbps || 0), f.minKbps, f.maxKbps));
    if (sourceKbps && kbps > sourceKbps * 1.02) {
      notes.push({
        level: 'info',
        text: `Acima da taxa original (${Math.round(sourceKbps)} kbps): o arquivo ficará maior sem ganho real de qualidade.`,
      });
    }
    if (channels > 1 && kbps < f.monoBelowKbps) {
      channels = 1;
      notes.push({ level: 'info', text: 'Em taxas baixas, o áudio foi convertido para mono.' });
    }
  } else {
    const preset = QUALITIES[input.quality] || QUALITIES.balanced;
    kbps = preset.lossy[f.key];
    if (kbps > ceiling) {
      kbps = ceiling;
      notes.push({
        level: 'info',
        text: ceilingCause === 'source'
          ? `Taxa limitada à do original (${Math.round(sourceKbps)} kbps): mais que isso não melhoraria o som.`
          : `Taxa limitada a ${ceiling} kbps, o máximo do ${f.label}.`,
      });
    }
    if (channels > 1 && kbps < f.monoBelowKbps) {
      channels = 1;
      notes.push({ level: 'info', text: 'Em taxas baixas, o áudio foi convertido para mono.' });
    }
    kbps = quantizeKbps(f, kbps);
  }

  const estimatedBytes = estimateLossy(f, kbps, duration, metaBytes);
  if (targetBytes) {
    targetMet = estimatedBytes <= targetBytes;
    if (!targetMet && !notes.some((n) => n.level === 'warn')) {
      notes.push({ level: 'warn', text: `Tamanho estimado ${fmtMB(estimatedBytes)}, acima da meta de ${fmtMB(targetBytes)}.` });
    }
  }

  return {
    ...base, channels, bitDepth: null, pcmCodec: null, bitrateKbps: kbps,
    estimatedBytes, approximate: false, targetMet, notes,
  };
}

function estimateLossy(f, kbps, duration, metaBytes) {
  return Math.round(duration * kbps * 125 * (1 + f.overhead) + metaBytes + CONTAINER_BYTES);
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function fmtMB(bytes) {
  const mb = bytes / MB;
  const digits = mb >= 100 ? 0 : 1;
  return `${mb.toFixed(digits).replace('.', ',')} MB`;
}

// Converte o resultado de probe() + ajustes da interface no plano. Usado no servidor e no navegador.
export function planFromMeta(meta, settings) {
  const targetMB = settings.targetMB == null || settings.targetMB === '' ? null : Number(settings.targetMB);
  return planConversion({
    format: settings.format,
    quality: settings.quality ?? 'balanced',
    customKbps: Number(settings.customKbps) || 0,
    targetBytes: targetMB ? targetMB * MB : null,
    duration: meta.duration,
    sourceKbps: meta.sourceKbps,
    sourceChannels: meta.channels,
    sourceSampleRate: meta.sampleRate,
    sourceBitDepth: meta.bitDepth,
    sourceLossless: meta.lossless,
    coverBytes: meta.coverBytes,
    keepMetadata: settings.keepMetadata !== false,
  });
}
