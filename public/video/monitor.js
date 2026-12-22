// Monitor: toca o vídeo escolhido, como a janela de programa de um editor.
export function clock(sec, tenths = false) {
  const s = Math.max(0, sec || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = Math.floor(s % 60);
  const base = `${h ? `${h}:` : ''}${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return tenths ? `${base},${Math.floor((s * 10) % 10)}` : base;
}

export function createMonitor(root, { onTime = () => {} } = {}) {
  const video = root.querySelector('video');
  const msg = root.querySelector('.monitor-msg');
  const play = root.querySelector('.play');
  const time = root.querySelector('.timecode');
  const scrub = root.querySelector('.scrub');
  let url = null;
  let stopAt = null;
  let wanted = null; // último ponto pedido enquanto o vídeo ainda procura o anterior

  const show = () => {
    const t = wanted ?? video.currentTime;
    const d = Number.isFinite(video.duration) ? video.duration : 0;
    time.textContent = `${clock(t, true)} / ${clock(d, true)}`;
    scrub.max = String(d || 1);
    scrub.value = String(t);
    scrub.setAttribute('aria-valuetext', `${clock(t)} de ${clock(d)}`);
    onTime(t);
  };
  const tick = () => {
    if (stopAt != null && video.currentTime >= stopAt) { video.pause(); stopAt = null; }
    show();
    if (!video.paused) requestAnimationFrame(tick);
  };
  const seek = (t) => {
    if (!url) return;
    stopAt = null;
    wanted = Math.max(0, Math.min(video.duration || 0, t));
    if (!video.seeking) video.currentTime = wanted;
    show();
  };
  video.addEventListener('seeked', () => {
    if (wanted != null && Math.abs(video.currentTime - wanted) > 0.05) video.currentTime = wanted;
    else { wanted = null; show(); }
  });
  const setPlaying = (on) => { play.classList.toggle('on', on); play.setAttribute('aria-label', on ? 'Pausar' : 'Reproduzir'); };
  const toggle = () => {
    if (play.disabled) return;
    if (video.paused) video.play().catch(() => {}); else video.pause();
  };
  play.addEventListener('click', () => { stopAt = null; toggle(); });
  video.addEventListener('click', toggle);
  video.addEventListener('play', () => { setPlaying(true); tick(); });
  video.addEventListener('pause', () => { setPlaying(false); show(); });
  video.addEventListener('loadedmetadata', () => { play.disabled = false; scrub.disabled = false; show(); });
  video.addEventListener('error', () => {
    if (!url) return;
    play.disabled = true; scrub.disabled = true;
    video.hidden = true; msg.hidden = false;
    msg.textContent = 'Este navegador não reproduz esse formato, mas cortar e converter funciona normalmente.';
  });
  scrub.addEventListener('input', () => seek(Number(scrub.value)));

  return {
    video,
    toggle,
    seek,
    get playable() { return !play.disabled; },
    /** Toca só um trecho. */
    playRange(a, b) {
      if (play.disabled) return;
      seek(a); stopAt = b;
      video.play().catch(() => {});
    },
    pause() { video.pause(); },
    load(file) {
      video.pause();
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(file);
      stopAt = null; wanted = null;
      root.classList.add('loaded');
      msg.hidden = true; video.hidden = false; play.disabled = true; scrub.disabled = true;
      video.src = url;
      return url;
    },
  };
}
