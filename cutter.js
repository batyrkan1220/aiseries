// Автонарезка полного сериала на короткие серии.
// Нужен ffmpeg (есть в Dockerfile). Логика:
//   1. Один проход анализа: громкость по секундам, паузы в речи, смены сцен.
//   2. Кривая напряжения: громкие/резкие места + частые смены кадров.
//   3. Режем рядом с нужной длиной, но там, где перед разрезом пик напряжения
//      (зритель хочет узнать, что дальше), а сам разрез попадает в паузу или смену сцены.
//   4. Кодируем серии в вертикальный 9:16, собираем трейлер из лучших моментов и постер.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function run(bin, args, onLine) {
  return new Promise((ok, no) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', buf = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => {
      buf += d; let i;
      while ((i = buf.search(/[\r\n]/)) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l && onLine) onLine(l); }
    });
    p.on('error', e => no(e.code === 'ENOENT' ? new Error('На сервере не установлен ffmpeg') : e));
    p.on('close', code => code === 0 ? ok(out) : no(new Error(`${bin} завершился с кодом ${code}`)));
  });
}

async function probe(file) {
  const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file]));
  const v = (j.streams || []).find(s => s.codec_type === 'video');
  if (!v) throw new Error('В файле нет видео');
  return { dur: +j.format.duration, w: v.width, h: v.height, audio: (j.streams || []).some(s => s.codec_type === 'audio') };
}

// Анализ: 1 проход, маленькое разрешение — быстро даже для длинных фильмов
async function analyze(file, info, onp, start = 0, len = info.dur) {
  const N = Math.ceil(info.dur);
  const loud = new Array(N).fill(-90), scenes = [], silences = [];
  const fc = ['[0:v]fps=5,scale=160:-2,select=\'gt(scene,0.3)\',showinfo[vo]'];
  if (info.audio) fc.push('[0:a]aformat=channel_layouts=mono,aresample=8000,asetnsamples=n=8000:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level,silencedetect=noise=-32dB:d=0.35[ao]');
  const args = ['-hide_banner', '-nostdin', ...(start ? ['-ss', String(start)] : []), ...(len < info.dur ? ['-t', String(len)] : []), '-i', file, '-filter_complex', fc.join(';'), '-map', '[vo]', '-f', 'null', '-'];
  if (info.audio) args.push('-map', '[ao]', '-f', 'null', '-');
  let t = 0;
  await run('ffmpeg', args, l => {
    let m;
    if (l.includes('Parsed_showinfo') && (m = /pts_time:([\d.]+)/.exec(l))) { scenes.push(start + +m[1]); onp(Math.min(1, +m[1] / len)); }
    else if (l.includes('Parsed_ametadata') && (m = /pts_time:([\d.]+)/.exec(l))) { t = Math.floor(start + +m[1]); onp(Math.min(1, +m[1] / len)); }
    else if ((m = /RMS_level=(-?[\d.]+|-inf)/.exec(l)) && t < N) loud[t] = m[1] === '-inf' ? -90 : Math.max(-90, +m[1]);
    else if ((m = /silence_start: ([\d.]+)/.exec(l))) silences.push({ s: start + +m[1] });
    else if ((m = /silence_end: ([\d.]+)/.exec(l)) && silences.length) silences[silences.length - 1].e = start + +m[1];
  });
  return { N, loud, scenes, silences: silences.map(x => ({ s: x.s, e: x.e ?? Math.min(info.dur, start + len) })) };
}

// Кривая напряжения 0..1 по секундам
function excitement({ N, loud, scenes }, hasAudio) {
  const sorted = [...loud].sort((a, b) => a - b), q = p => sorted[Math.floor(p * (N - 1))];
  const lo = q(.5), hi = Math.max(q(.95), lo + 6);
  const norm = loud.map(x => Math.max(0, Math.min(1, (x - lo) / (hi - lo))));
  const smooth = (a, r) => a.map((_, i) => { let s = 0, n = 0; for (let k = Math.max(0, i - r); k <= Math.min(N - 1, i + r); k++) { s += a[k]; n++; } return s / n; });
  const sl = smooth(norm, 2);
  const jump = norm.map((x, i) => Math.max(0, x - (norm[i - 3] ?? x)));
  const sc = new Array(N).fill(0); scenes.forEach(t => { const i = Math.floor(t); for (let k = i - 3; k <= i + 3; k++) if (k >= 0 && k < N) sc[k]++; });
  const scMax = Math.max(1, ...sc);
  return sl.map((x, i) => hasAudio ? .55 * x + .25 * Math.min(1, jump[i] * 2) + .2 * sc[i] / scMax : sc[i] / scMax);
}

// Точки разреза: серии около target секунд, конец каждой — на пике напряжения
function planCuts(dur, ex, a, o) {
  const { target, min, max } = o;
  const cands = [
    ...a.silences.map(s => ({ t: Math.min(s.e, s.s + 0.25), kind: 1 })),   // сразу после начала паузы
    ...a.scenes.map(t => ({ t: Math.max(0, t - 0.05), kind: 2 }))          // перед сменой сцены
  ].sort((x, y) => x.t - y.t);
  const tension = t => { let s = 0, w = 0; for (let k = 1; k <= 10; k++) { const i = Math.floor(t) - k; if (i >= 0) { const wt = 11 - k; s += ex[i] * wt; w += wt; } } return w ? s / w : 0; };
  const cuts = [];
  let start = 0;
  while (dur - start > max) {
    const win = cands.filter(c => c.t >= start + min && c.t <= start + max);
    let best = null;
    for (const c of win) {
      const len = c.t - start;
      const score = tension(c.t) * 1.0 + (c.kind === 1 ? .25 : .15) - .45 * Math.abs(len - target) / target;
      if (!best || score > best.score) best = { ...c, score };
    }
    const t = best ? best.t : start + target;
    cuts.push({ start, end: t, hook: Math.round(Math.max(0, Math.min(1, tension(t))) * 100) });
    start = t;
  }
  if (dur - start < min * 0.5 && cuts.length) cuts[cuts.length - 1].end = dur; // короткий хвост — к последней серии
  else cuts.push({ start, end: dur, hook: 100 });                                 // финал
  return cuts;
}

// Лучшие моменты для трейлера и постера (не берём последние 35% — без спойлеров)
function highlights(ex, dur, n) {
  const lim = Math.floor(ex.length * 0.65), picks = [];
  const idx = ex.map((v, i) => [v, i]).filter(([, i]) => i > 5 && i < lim).sort((a, b) => b[0] - a[0]);
  for (const [v, i] of idx) { if (picks.length >= n) break; if (picks.every(p => Math.abs(p - i) > 25)) picks.push(i); }
  return picks.sort((a, b) => a - b).map(i => ({ start: Math.max(0, i - 3), len: Math.min(5, dur - Math.max(0, i - 3)) }));
}

function vf(fmt, w, h) {
  if (fmt === 'keep') return ['-vf', `scale='min(720,iw)':-2,setsar=1`];
  if (fmt === 'blur') return ['-filter_complex', `[0:v]split[a][b];[a]scale=180:320:force_original_aspect_ratio=increase,crop=180:320,boxblur=8:2,scale=720:1280[bg];[b]scale=720:1280:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`];
  return ['-vf', 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1']; // crop
}
const ENC = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart'];

async function encode(src, start, len, out, fmt, info, onp) {
  await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-ss', start.toFixed(3), '-i', src, '-t', len.toFixed(3), ...vf(fmt, info.w, info.h), ...ENC, out], l => {
    const m = /time=(\d+):(\d+):([\d.]+)/.exec(l); if (m) onp(Math.min(1, (+m[1] * 3600 + +m[2] * 60 + +m[3]) / len));
  });
}

/**
 * Нарезать файл. opts: {target, min, max, format:'crop'|'blur'|'keep', trailer:bool, poster:bool, outDir, prefix}
 * onp(stage, fraction)
 */
async function autocut(src, opts, onp) {
  const o = { target: 90, format: 'crop', trailer: true, poster: true, ...opts };
  o.min = o.min || Math.round(o.target * 0.65); o.max = o.max || Math.round(o.target * 1.45);
  const info = await probe(src);
  if (info.dur < o.min * 2) throw new Error('Видео слишком короткое для нарезки');
  onp('Анализирую видео: звук, паузы, смены сцен', 0);
  const a = await analyze(src, info, f => onp('Анализирую видео: звук, паузы, смены сцен', f * 0.15));
  const ex = excitement(a, info.audio);
  const cuts = planCuts(info.dur, ex, a, o);
  const hl = o.trailer || o.poster ? highlights(ex, info.dur, 6) : [];
  const total = cuts.reduce((s, c) => s + c.end - c.start, 0) + (o.trailer ? hl.reduce((s, h) => s + h.len, 0) : 0);
  let done = 0;
  const step = (label, len) => f => onp(label, 0.15 + 0.85 * (done + f * len) / total);
  const episodes = [];
  for (let i = 0; i < cuts.length; i++) {
    const c = cuts[i], len = c.end - c.start, name = `${o.prefix}-${String(i + 1).padStart(3, '0')}.mp4`;
    await encode(src, c.start, len, path.join(o.outDir, name), o.format, info, step(`Режу серию ${i + 1} из ${cuts.length}`, len));
    done += len;
    episodes.push({ file: name, start: +c.start.toFixed(2), dur: +len.toFixed(1), hook: c.hook });
  }
  let trailer = null, poster = null;
  if (o.trailer && hl.length >= 2) {
    const parts = [];
    for (let i = 0; i < hl.length; i++) {
      const pf = path.join(o.outDir, `${o.prefix}-tr${i}.mp4`);
      await encode(src, hl[i].start, hl[i].len, pf, o.format, info, step('Собираю трейлер из лучших моментов', hl[i].len));
      done += hl[i].len; parts.push(pf);
    }
    const list = path.join(o.outDir, `${o.prefix}-tr.txt`);
    fs.writeFileSync(list, parts.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'));
    trailer = `${o.prefix}-trailer.mp4`;
    await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', path.join(o.outDir, trailer)]);
    parts.concat(list).forEach(p => fs.unlink(p, () => {}));
  }
  if (o.poster) {
    const t = hl.length ? hl[0].start + 3 : info.dur * 0.2;
    poster = `${o.prefix}-poster.jpg`;
    const crop = o.format === 'keep' ? `scale='min(720,iw)':-2` : 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280';
    await run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-ss', t.toFixed(2), '-i', src, '-frames:v', '1', '-vf', crop, '-q:v', '3', path.join(o.outDir, poster)]);
  }
  onp('Готово', 1);
  return { episodes, trailer, poster, duration: info.dur };
}

module.exports = { autocut, probe, analyze, excitement, planCuts, highlights, encode, run, vf };
