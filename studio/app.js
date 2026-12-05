'use strict';
const StudioCore = (function createCore() {
  const db = value => value > 0 ? 20 * Math.log10(value) : -Infinity;
  const clock = seconds => {
    const ms = Math.round(seconds * 1000);
    return [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
      .map(n => String(n).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0');
  };
  function timestamp(value, ass = false) {
    const m = String(value).trim().match(ass ? /^(\d+):([0-5]\d):([0-5]\d)\.(\d{2})$/ : /^(\d+):([0-5]\d):([0-5]\d)[,.](\d{1,3})$/);
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number('0.' + m[4]) : NaN;
  }
  function parseSubtitles(source) {
    source = String(source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (source.length > 2000000) throw new RangeError('subtitle-size');
    const cues = [], issues = [];
    const add = (start, end, text, line) => {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > 359999) {
        issues.push({ type: 'invalid-time', line }); return;
      }
      text = text.split('\n').map(s => s.trim()).filter(Boolean).join('\n');
      if (!text) { issues.push({ type: 'empty-text', line }); return; }
      cues.push({ start, end, text, line });
    };
    const ass = /^\s*\[Events\]\s*$/im.test(source);
    if (ass) {
      let events = false;
      let format = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
      source.split('\n').forEach((line, i) => {
        if (/^\s*\[/.test(line)) { events = /^\s*\[Events\]\s*$/i.test(line); return; }
        if (!events) return;
        if (/^\s*Format:/i.test(line)) { format = line.replace(/^\s*Format:\s*/i, '').toLowerCase().split(',').map(s => s.trim()); return; }
        if (!/^\s*Dialogue:/i.test(line)) return;
        const parts = line.replace(/^\s*Dialogue:\s*/i, '').split(',');
        if (format.at(-1) !== 'text' || !format.includes('start') || !format.includes('end') || parts.length < format.length) {
          issues.push({ type: 'malformed', line: i + 1 }); return;
        }
        const text = parts.slice(format.length - 1).join(',').replace(/\{\\[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ');
        add(timestamp(parts[format.indexOf('start')], true), timestamp(parts[format.indexOf('end')], true), text, i + 1);
      });
    } else {
      const lines = source.split('\n');
      let cursor = 0;
      while (cursor < lines.length) {
        while (cursor < lines.length && !lines[cursor].trim()) cursor++;
        if (cursor === lines.length) break;
        const start = cursor, block = [];
        while (cursor < lines.length && lines[cursor].trim()) block.push(lines[cursor++]);
        const at = /^\d+\s*$/.test(block[0]) ? 1 : 0;
        const m = (block[at] || '').match(/^\s*(\S+)\s*-->\s*(\S+)\s*$/);
        if (!m) issues.push({ type: 'malformed', line: start + 1 });
        else add(timestamp(m[1]), timestamp(m[2]), block.slice(at + 1).join('\n'), start + at + 1);
      }
    }
    cues.sort((a, b) => a.start - b.start || a.line - b.line);
    let furthest = null;
    for (const cue of cues) {
      if (cue.end - cue.start > 10) issues.push({ type: 'long', line: cue.line });
      if (furthest && cue.start < furthest.end) issues.push({ type: 'overlap', line: cue.line, other: furthest.line });
      if (cue.start - (furthest ? furthest.end : 0) > 5) issues.push({ type: 'gap', line: cue.line });
      if (!furthest || cue.end > furthest.end) furthest = cue;
    }
    if (!cues.length && !issues.length) issues.push({ type: 'empty', line: 1 });
    return { format: ass ? 'ASS' : 'SRT', cues, issues, lineCount: source.split('\n').filter(s => s.trim()).length };
  }
  function toSrt(cues) {
    return [...cues].sort((a, b) => a.start - b.start || a.end - b.end)
      .map((cue, i) => `${i + 1}\n${clock(cue.start)} --> ${clock(cue.end)}\n${cue.text}\n`).join('\n');
  }
  function frameClock(frame) {
    return [Math.floor(frame / 86400), Math.floor(frame / 1440) % 60, Math.floor(frame / 24) % 60, frame % 24]
      .map(n => String(n).padStart(2, '0')).join(':');
  }
  function planShots(duration, bpm, target) {
    if (![duration, bpm, target].every(Number.isFinite) || duration < 1 / 24 || duration > 7200 || bpm < 10 || bpm > 400 || target < 1 / 24 || target > 600) {
      throw new RangeError('planner-input');
    }
    const totalFrames = Math.round(duration * 24), framesPerBeat = 1440 / bpm, shots = [];
    let start = 0;
    while (start < totalFrames) {
      if (shots.length >= 2000) throw new RangeError('planner-count');
      const desired = start + target * 24;
      const beat = Math.max(Math.round(desired / framesPerBeat), Math.floor(start / framesPerBeat) + 1);
      const end = Math.min(totalFrames, Math.max(start + 1, Math.round(beat * framesPerBeat)));
      shots.push({ shot: shots.length + 1, startFrame: start, endFrame: end, frames: end - start,
        startSeconds: start / 24, endSeconds: end / 24, in: frameClock(start), out: frameClock(end) });
      start = end;
    }
    return { fps: 24, bpm, requestedDuration: duration, duration: totalFrames / 24, totalFrames, targetSeconds: target,
      endFrameExclusive: true, shots };
  }
  function filterCoefficients(rate, highpass) {
    const f = highpass ? 38.13547087602444 : 1681.974450955533;
    const q = highpass ? 0.5003270373238773 : 0.7071752369554196;
    const k = Math.tan(Math.PI * f / rate), a0 = 1 + k / q + k * k;
    if (highpass) return [1, -2, 1, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0];
    const vh = 10 ** (3.999843853973347 / 20), vb = vh ** 0.4996667741545416;
    return [(vh + vb * k / q + k * k) / a0, 2 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0,
      2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0];
  }
  function analyzeAudio(channels, sampleRate) {
    if (!Array.isArray(channels) || channels.length < 1 || channels.length > 8 || !Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 384000) throw new RangeError('audio-input');
    const length = channels[0].length;
    if (!length || channels.some(c => c.length !== length)) throw new RangeError('audio-input');
    const hop = Math.round(sampleRate * 0.1), bins = new Float64Array(Math.ceil(length / hop));
    const waveform = Array.from({ length: Math.min(800, length) }, () => ({ min: 0, max: 0 }));
    // Three extra phases + original samples = 4x windowed-sinc estimate.
    const phases = [0.25, 0.5, 0.75].map(phase => {
      const taps = [];
      for (let j = -7; j <= 8; j++) {
        const x = phase - j;
        taps.push({ j, w: Math.sin(Math.PI * x) / (Math.PI * x) * (0.5 + 0.5 * Math.cos(Math.PI * x / 8)) });
      }
      const sum = taps.reduce((s, t) => s + t.w, 0);
      return taps.map(t => ({ j: t.j, w: t.w / sum }));
    });
    const shelf = filterCoefficients(sampleRate, false), hp = filterCoefficients(sampleRate, true);
    let peak = 0, truePeak = 0, squares = 0;
    for (const samples of channels) {
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0, h1 = 0, h2 = 0, z1 = 0, z2 = 0;
      for (let i = 0; i < length; i++) {
        const x = samples[i];
        if (!Number.isFinite(x)) throw new RangeError('audio-input');
        peak = Math.max(peak, Math.abs(x)); squares += x * x;
        const w = waveform[Math.min(waveform.length - 1, Math.floor(i * waveform.length / length))];
        w.min = Math.min(w.min, x); w.max = Math.max(w.max, x);
        const y = shelf[0] * x + shelf[1] * x1 + shelf[2] * x2 - shelf[3] * y1 - shelf[4] * y2;
        x2 = x1; x1 = x; y2 = y1; y1 = y;
        const z = hp[0] * y + hp[1] * h1 + hp[2] * h2 - hp[3] * z1 - hp[4] * z2;
        h2 = h1; h1 = y; z2 = z1; z1 = z;
        bins[Math.floor(i / hop)] += z * z;
        for (const taps of phases) {
          let interpolated = 0;
          for (const t of taps) {
            const at = i + t.j;
            if (at >= 0 && at < length) interpolated += samples[at] * t.w;
          }
          truePeak = Math.max(truePeak, Math.abs(interpolated));
        }
      }
    }
    const blocks = [];
    for (let i = 0; i < bins.length; i++) {
      if (length >= hop * 4 && (i + 4) * hop > length) break;
      const count = Math.min(length, (i + 4) * hop) - i * hop;
      const energy = (bins[i] + (bins[i + 1] || 0) + (bins[i + 2] || 0) + (bins[i + 3] || 0)) / count;
      if (-0.691 + 10 * Math.log10(energy) >= -70) blocks.push(energy);
      if (length < hop * 4) break;
    }
    const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
    const preliminary = blocks.length ? mean(blocks) : 0;
    const gated = blocks.filter(e => e >= preliminary * 0.1);
    const rms = Math.sqrt(squares / (length * channels.length));
    return { duration: length / sampleRate, sampleRate, channels: channels.length, peakDbfs: db(peak), rmsDbfs: db(rms),
      truePeakDbtp: db(Math.max(peak, truePeak)), integratedLufs: channels.length > 2 ? null : gated.length ? -0.691 + 10 * Math.log10(mean(gated)) : -Infinity,
      dynamicRangeDb: rms > 0 ? db(peak) - db(rms) : 0, waveform };
  }
  return { parseSubtitles, toSrt, planShots, analyzeAudio, clock, frameClock };
})();
(function browserApp(Core, workerSource) {
  const $ = id => document.getElementById(id);
  let language = 'en', audio = null, subtitles = null, plan = null, audioJob = 0, subtitleJob = 0;
  let cancelAudio = () => {}, playing = false, previousTick = 0, previewFrame = 0;
  const tr = (en, vi) => language === 'en' ? en : vi;
  const number = (n, digits = 1) => n === null ? tr('Unavailable', 'Không có') : Number.isFinite(n) ? n.toFixed(digits) : '−∞';
  const status = (id, message) => { if ($(id)) $(id).textContent = message; };
  const messages = {
    'invalid-time': ['Invalid or reversed timestamp', 'Mốc thời gian sai hoặc đảo ngược'],
    'empty-text': ['Empty subtitle', 'Phụ đề trống'], malformed: ['Malformed cue', 'Khối phụ đề sai định dạng'],
    overlap: ['Overlapping cues', 'Các câu chồng thời gian'], long: ['Display longer than 10 seconds', 'Hiển thị quá 10 giây'],
    gap: ['Gap longer than 5 seconds', 'Khoảng trống quá 5 giây'], empty: ['No subtitle cues', 'Không có câu phụ đề']
  };
  function metric(container, label, value, detail) {
    const item = document.createElement('div'); item.className = 'metric';
    for (const [tag, text] of [['dt', label], ['dd', value], ['small', detail || '']]) {
      const node = document.createElement(tag); node.textContent = text; item.append(node);
    }
    container.append(item);
  }
  function download(name, body, type) {
    const url = URL.createObjectURL(new Blob([body], { type }));
    const link = document.createElement('a'); link.href = url; link.download = name; document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function renderAudio() {
    if (!audio) return;
    const out = $('audio-metrics'); out.replaceChildren();
    metric(out, tr('Duration', 'Thời lượng'), number(audio.duration, 2) + ' s');
    metric(out, tr('Decoded sample rate', 'Tần số lấy mẫu đã giải mã'), audio.sampleRate.toLocaleString(language) + ' Hz');
    metric(out, tr('Channels', 'Số kênh'), String(audio.channels));
    metric(out, 'Peak', number(audio.peakDbfs, 2) + ' dBFS');
    metric(out, 'RMS', number(audio.rmsDbfs, 2) + ' dBFS');
    metric(out, tr('Integrated loudness · estimate', 'Loudness tích hợp · ước lượng'), number(audio.integratedLufs) + (audio.integratedLufs === null ? '' : ' LUFS'));
    metric(out, tr('True peak · estimate', 'True peak · ước lượng'), number(audio.truePeakDbtp, 2) + ' dBTP', tr('4× windowed-sinc', 'Nội suy sinc cửa sổ 4×'));
    metric(out, tr('Dynamic range', 'Dải động'), number(audio.dynamicRangeDb, 2) + ' dB', tr('Peak / RMS crest factor', 'Hệ số đỉnh Peak / RMS'));
    const finite = Number.isFinite(audio.integratedLufs);
    const loudness = finite ? (audio.integratedLufs + 14).toFixed(1) : null;
    status('audio-target', tr('YouTube / Spotify reference: −14 LUFS; ≤ −1.0 dBTP. ', 'Mốc tham chiếu YouTube / Spotify: −14 LUFS; ≤ −1,0 dBTP. ')
      + (loudness !== null ? tr('Loudness offset: ', 'Lệch loudness: ') + loudness + ' LU. ' : tr('No measurable mono/stereo loudness. ', 'Không đo được loudness mono/stereo. '))
      + tr('Peak headroom: ', 'Khoảng trống đỉnh: ') + (audio.truePeakDbtp <= -1 ? tr('within reference.', 'đạt mốc.') : tr('above reference.', 'vượt mốc.')));
    const canvas = $('waveform'), ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.fillStyle = '#d4af37';
    audio.waveform.forEach((v, i) => {
      const x = i * canvas.width / audio.waveform.length, middle = canvas.height / 2;
      ctx.fillRect(x, middle - v.max * middle, Math.max(1, canvas.width / audio.waveform.length), Math.max(1, (v.max - v.min) * middle));
    });
  }
  async function inspectAudio(file) {
    const job = ++audioJob; cancelAudio(); audio = null; $('audio-result').hidden = true;
    status('audio-name', file ? file.name : '');
    const fail = () => status('audio-status', tr('Cannot decode this file. Try a supported WAV, MP3 or FLAC (maximum 120 MiB).', 'Không giải mã được. Hãy thử WAV, MP3 hoặc FLAC được hỗ trợ (tối đa 120 MiB).'));
    if (!file || !/\.(wav|mp3|flac)$/i.test(file.name) || !file.size || file.size > 120 * 1024 * 1024) { fail(); return; }
    status('audio-status', tr('Decoding and measuring locally…', 'Đang giải mã và đo trên máy…'));
    let context;
    try {
      const Context = window.AudioContext || window.webkitAudioContext;
      context = new Context();
      const buffer = await context.decodeAudioData(await file.arrayBuffer());
      if (job !== audioJob) return;
      const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i).slice());
      const sampleRate = buffer.sampleRate;
      const measured = await new Promise((resolve, reject) => {
        const url = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
        const worker = new Worker(url);
        const finish = (error, value) => {
          worker.terminate(); URL.revokeObjectURL(url); cancelAudio = () => {};
          if (error) reject(error); else resolve(value);
        };
        cancelAudio = () => finish(new Error('cancelled'));
        worker.onmessage = event => event.data.error ? finish(new Error('analysis')) : finish(null, event.data);
        worker.onerror = () => finish(new Error('analysis'));
        worker.postMessage({ channels, sampleRate }, channels.map(c => c.buffer));
      });
      if (job !== audioJob) return;
      audio = measured; $('audio-result').hidden = false; renderAudio();
      status('audio-status', tr('Analysis complete. Your audio stayed on this device.', 'Đã đo xong. Audio vẫn ở trên thiết bị này.'));
    } catch { if (job === audioJob) fail(); }
    finally { if (context) await context.close().catch(() => {}); }
  }
  function stopPreview() { playing = false; cancelAnimationFrame(previewFrame); $('preview-play').textContent = tr('Play preview', 'Chạy xem trước'); }
  function paintPreview() {
    const time = Number($('preview-time').value);
    status('preview-clock', Core.clock(time));
    const active = subtitles ? subtitles.cues.filter(c => c.start <= time && c.end > time).map(c => c.text) : [];
    status('preview-text', active.join('\n') || '♪');
  }
  function clearSubtitles() {
    subtitles = null; stopPreview(); $('srt-download').disabled = true; $('subtitle-result').hidden = true;
    $('preview-time').value = 0; paintPreview();
  }
  function renderSubtitles() {
    if (!subtitles) return;
    status('subtitle-summary', `${subtitles.format} · ${subtitles.lineCount} ${tr('non-empty source lines', 'dòng nguồn có chữ')} · ${subtitles.cues.length} ${tr('valid cues', 'câu hợp lệ')} · ${subtitles.issues.length} ${tr('findings', 'điểm cần xem')}`);
    const list = $('subtitle-issues'); list.replaceChildren();
    for (const issue of subtitles.issues.slice(0, 200)) {
      const li = document.createElement('li'); li.textContent = `${tr('Line', 'Dòng')} ${issue.line}: ${messages[issue.type][language === 'en' ? 0 : 1]}${issue.other ? ` (${tr('with line', 'với dòng')} ${issue.other})` : ''}`; list.append(li);
    }
    if (subtitles.issues.length > 200) { const li = document.createElement('li'); li.textContent = tr('Showing the first 200 findings.', 'Đang hiện 200 điểm đầu.'); list.append(li); }
    if (!subtitles.issues.length) { const li = document.createElement('li'); li.textContent = tr('No timing issues found.', 'Không thấy lỗi thời gian.'); list.append(li); }
    paintPreview();
  }
  function validateSubtitles() {
    clearSubtitles();
    try {
      subtitles = Core.parseSubtitles($('subtitle-source').value);
      $('subtitle-result').hidden = false; $('srt-download').disabled = !subtitles.cues.length;
      $('preview-time').max = String(Math.max(0, ...subtitles.cues.map(c => c.end)));
      renderSubtitles();
    } catch { status('subtitle-status', tr('Subtitle text is too large (maximum 2 MB).', 'Nội dung phụ đề quá lớn (tối đa 2 MB).')); }
  }
  function renderPlan() {
    if (!plan) return;
    status('planner-summary', `${plan.shots.length} ${tr('shots', 'cảnh')} · ${plan.totalFrames} frames · 24 fps · ${number(plan.duration, 3)} s`);
    const body = $('shot-rows'); body.replaceChildren();
    for (const shot of plan.shots) {
      const row = document.createElement('tr');
      for (const value of [shot.shot, shot.in, shot.out, shot.frames]) { const cell = document.createElement('td'); cell.textContent = String(value); row.append(cell); }
      body.append(row);
    }
  }
  function setLanguage(next) {
    language = next; document.documentElement.lang = next;
    document.querySelectorAll('[data-en][data-vi]').forEach(node => { node.textContent = node.dataset[next]; });
    document.querySelectorAll('[data-placeholder-en]').forEach(node => { node.placeholder = node.dataset[next === 'en' ? 'placeholderEn' : 'placeholderVi']; });
    document.querySelectorAll('[data-language]').forEach(node => { node.setAttribute('aria-pressed', String(node.dataset.language === next)); });
    // Operational status is cleared on language change; numeric results are re-rendered.
    for (const id of ['audio-status', 'subtitle-status', 'planner-status']) status(id, '');
    renderAudio(); renderSubtitles(); renderPlan();
    if ($('preview-play')) { $('preview-play').textContent = playing ? tr('Pause', 'Tạm dừng') : tr('Play preview', 'Chạy xem trước'); paintPreview(); }
  }
  document.querySelectorAll('[data-language]').forEach(node => node.addEventListener('click', () => setLanguage(node.dataset.language)));
  if (!$('audio-file')) return;
  $('audio-file').addEventListener('change', event => { inspectAudio(event.target.files[0]); event.target.value = ''; });
  const zone = $('drop-zone');
  for (const name of ['dragenter', 'dragover', 'dragleave', 'drop']) zone.addEventListener(name, event => {
    event.preventDefault(); zone.classList.toggle('dragging', name === 'dragenter' || name === 'dragover');
    if (name === 'drop') inspectAudio(event.dataTransfer.files[0]);
  });
  $('subtitle-source').addEventListener('input', () => { ++subtitleJob; clearSubtitles(); status('subtitle-status', tr('Source changed. Validate again.', 'Nguồn đã đổi. Hãy kiểm lại.')); });
  $('subtitle-file').addEventListener('change', async event => {
    const file = event.target.files[0], job = ++subtitleJob; event.target.value = ''; clearSubtitles();
    if (!file || !/\.(srt|ass)$/i.test(file.name) || file.size > 2000000) { status('subtitle-status', tr('Choose an SRT or ASS file up to 2 MB.', 'Chọn file SRT hoặc ASS tối đa 2 MB.')); return; }
    try { const text = await file.text(); if (job !== subtitleJob) return; $('subtitle-source').value = text; status('subtitle-status', ''); validateSubtitles(); }
    catch { status('subtitle-status', tr('Cannot read this subtitle file.', 'Không đọc được file phụ đề.')); }
  });
  $('validate-subtitles').addEventListener('click', () => { status('subtitle-status', ''); validateSubtitles(); });
  $('srt-download').addEventListener('click', () => { if (subtitles?.cues.length) download('subtitles-normalized.srt', Core.toSrt(subtitles.cues), 'application/x-subrip;charset=utf-8'); });
  $('preview-time').addEventListener('input', paintPreview);
  $('preview-play').addEventListener('click', () => {
    if (playing) { stopPreview(); return; }
    if (!subtitles?.cues.length) return;
    if (Number($('preview-time').value) >= Number($('preview-time').max)) $('preview-time').value = 0;
    playing = true; previousTick = performance.now(); $('preview-play').textContent = tr('Pause', 'Tạm dừng');
    const tick = now => {
      if (!playing) return;
      const next = Math.min(Number($('preview-time').max), Number($('preview-time').value) + (now - previousTick) / 1000);
      previousTick = now; $('preview-time').value = next; paintPreview();
      if (next >= Number($('preview-time').max)) stopPreview(); else previewFrame = requestAnimationFrame(tick);
    };
    previewFrame = requestAnimationFrame(tick);
  });
  $('planner-form').addEventListener('submit', event => {
    event.preventDefault(); plan = null; $('planner-result').hidden = true; $('json-download').disabled = true;
    try {
      plan = Core.planShots(Number($('song-duration').value), Number($('song-bpm').value), Number($('shot-target').value));
      renderPlan(); $('planner-result').hidden = false; $('json-download').disabled = false; status('planner-status', '');
    } catch { status('planner-status', tr('Use 0.042–7200 seconds, BPM 10–400 and shots 0.042–600 seconds; at most 2,000 shots.', 'Dùng 0,042–7200 giây, BPM 10–400 và cảnh 0,042–600 giây; tối đa 2.000 cảnh.')); }
  });
  for (const id of ['song-duration', 'song-bpm', 'shot-target']) $(id).addEventListener('input', () => { plan = null; $('planner-result').hidden = true; $('json-download').disabled = true; });
  $('json-download').addEventListener('click', () => { if (plan) download('mv-shot-plan-24fps.json', JSON.stringify(plan, null, 2), 'application/json'); });
  window.addEventListener('pagehide', () => { ++audioJob; cancelAudio(); stopPreview(); });
})(StudioCore, "const StudioCore = (function createCore() {\n  const db = value => value > 0 ? 20 * Math.log10(value) : -Infinity;\n  const clock = seconds => {\n    const ms = Math.round(seconds * 1000);\n    return [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]\n      .map(n => String(n).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0');\n  };\n  function timestamp(value, ass = false) {\n    const m = String(value).trim().match(ass ? /^(\\d+):([0-5]\\d):([0-5]\\d)\\.(\\d{2})$/ : /^(\\d+):([0-5]\\d):([0-5]\\d)[,.](\\d{1,3})$/);\n    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number('0.' + m[4]) : NaN;\n  }\n  function parseSubtitles(source) {\n    source = String(source).replace(/^\\uFEFF/, '').replace(/\\r\\n?/g, '\\n');\n    if (source.length > 2000000) throw new RangeError('subtitle-size');\n    const cues = [], issues = [];\n    const add = (start, end, text, line) => {\n      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > 359999) {\n        issues.push({ type: 'invalid-time', line }); return;\n      }\n      text = text.split('\\n').map(s => s.trim()).filter(Boolean).join('\\n');\n      if (!text) { issues.push({ type: 'empty-text', line }); return; }\n      cues.push({ start, end, text, line });\n    };\n    const ass = /^\\s*\\[Events\\]\\s*$/im.test(source);\n    if (ass) {\n      let events = false;\n      let format = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];\n      source.split('\\n').forEach((line, i) => {\n        if (/^\\s*\\[/.test(line)) { events = /^\\s*\\[Events\\]\\s*$/i.test(line); return; }\n        if (!events) return;\n        if (/^\\s*Format:/i.test(line)) { format = line.replace(/^\\s*Format:\\s*/i, '').toLowerCase().split(',').map(s => s.trim()); return; }\n        if (!/^\\s*Dialogue:/i.test(line)) return;\n        const parts = line.replace(/^\\s*Dialogue:\\s*/i, '').split(',');\n        if (format.at(-1) !== 'text' || !format.includes('start') || !format.includes('end') || parts.length < format.length) {\n          issues.push({ type: 'malformed', line: i + 1 }); return;\n        }\n        const text = parts.slice(format.length - 1).join(',').replace(/\\{\\\\[^}]*\\}/g, '').replace(/\\\\[Nn]/g, '\\n').replace(/\\\\h/g, ' ');\n        add(timestamp(parts[format.indexOf('start')], true), timestamp(parts[format.indexOf('end')], true), text, i + 1);\n      });\n    } else {\n      const lines = source.split('\\n');\n      let cursor = 0;\n      while (cursor < lines.length) {\n        while (cursor < lines.length && !lines[cursor].trim()) cursor++;\n        if (cursor === lines.length) break;\n        const start = cursor, block = [];\n        while (cursor < lines.length && lines[cursor].trim()) block.push(lines[cursor++]);\n        const at = /^\\d+\\s*$/.test(block[0]) ? 1 : 0;\n        const m = (block[at] || '').match(/^\\s*(\\S+)\\s*-->\\s*(\\S+)\\s*$/);\n        if (!m) issues.push({ type: 'malformed', line: start + 1 });\n        else add(timestamp(m[1]), timestamp(m[2]), block.slice(at + 1).join('\\n'), start + at + 1);\n      }\n    }\n    cues.sort((a, b) => a.start - b.start || a.line - b.line);\n    let furthest = null;\n    for (const cue of cues) {\n      if (cue.end - cue.start > 10) issues.push({ type: 'long', line: cue.line });\n      if (furthest && cue.start < furthest.end) issues.push({ type: 'overlap', line: cue.line, other: furthest.line });\n      if (cue.start - (furthest ? furthest.end : 0) > 5) issues.push({ type: 'gap', line: cue.line });\n      if (!furthest || cue.end > furthest.end) furthest = cue;\n    }\n    if (!cues.length && !issues.length) issues.push({ type: 'empty', line: 1 });\n    return { format: ass ? 'ASS' : 'SRT', cues, issues, lineCount: source.split('\\n').filter(s => s.trim()).length };\n  }\n  function toSrt(cues) {\n    return [...cues].sort((a, b) => a.start - b.start || a.end - b.end)\n      .map((cue, i) => `${i + 1}\\n${clock(cue.start)} --> ${clock(cue.end)}\\n${cue.text}\\n`).join('\\n');\n  }\n  function frameClock(frame) {\n    return [Math.floor(frame / 86400), Math.floor(frame / 1440) % 60, Math.floor(frame / 24) % 60, frame % 24]\n      .map(n => String(n).padStart(2, '0')).join(':');\n  }\n  function planShots(duration, bpm, target) {\n    if (![duration, bpm, target].every(Number.isFinite) || duration < 1 / 24 || duration > 7200 || bpm < 10 || bpm > 400 || target < 1 / 24 || target > 600) {\n      throw new RangeError('planner-input');\n    }\n    const totalFrames = Math.round(duration * 24), framesPerBeat = 1440 / bpm, shots = [];\n    let start = 0;\n    while (start < totalFrames) {\n      if (shots.length >= 2000) throw new RangeError('planner-count');\n      const desired = start + target * 24;\n      const beat = Math.max(Math.round(desired / framesPerBeat), Math.floor(start / framesPerBeat) + 1);\n      const end = Math.min(totalFrames, Math.max(start + 1, Math.round(beat * framesPerBeat)));\n      shots.push({ shot: shots.length + 1, startFrame: start, endFrame: end, frames: end - start,\n        startSeconds: start / 24, endSeconds: end / 24, in: frameClock(start), out: frameClock(end) });\n      start = end;\n    }\n    return { fps: 24, bpm, requestedDuration: duration, duration: totalFrames / 24, totalFrames, targetSeconds: target,\n      endFrameExclusive: true, shots };\n  }\n  function filterCoefficients(rate, highpass) {\n    const f = highpass ? 38.13547087602444 : 1681.974450955533;\n    const q = highpass ? 0.5003270373238773 : 0.7071752369554196;\n    const k = Math.tan(Math.PI * f / rate), a0 = 1 + k / q + k * k;\n    if (highpass) return [1, -2, 1, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0];\n    const vh = 10 ** (3.999843853973347 / 20), vb = vh ** 0.4996667741545416;\n    return [(vh + vb * k / q + k * k) / a0, 2 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0,\n      2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0];\n  }\n  function analyzeAudio(channels, sampleRate) {\n    if (!Array.isArray(channels) || channels.length < 1 || channels.length > 8 || !Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 384000) throw new RangeError('audio-input');\n    const length = channels[0].length;\n    if (!length || channels.some(c => c.length !== length)) throw new RangeError('audio-input');\n    const hop = Math.round(sampleRate * 0.1), bins = new Float64Array(Math.ceil(length / hop));\n    const waveform = Array.from({ length: Math.min(800, length) }, () => ({ min: 0, max: 0 }));\n    // Three extra phases + original samples = 4x windowed-sinc estimate.\n    const phases = [0.25, 0.5, 0.75].map(phase => {\n      const taps = [];\n      for (let j = -7; j <= 8; j++) {\n        const x = phase - j;\n        taps.push({ j, w: Math.sin(Math.PI * x) / (Math.PI * x) * (0.5 + 0.5 * Math.cos(Math.PI * x / 8)) });\n      }\n      const sum = taps.reduce((s, t) => s + t.w, 0);\n      return taps.map(t => ({ j: t.j, w: t.w / sum }));\n    });\n    const shelf = filterCoefficients(sampleRate, false), hp = filterCoefficients(sampleRate, true);\n    let peak = 0, truePeak = 0, squares = 0;\n    for (const samples of channels) {\n      let x1 = 0, x2 = 0, y1 = 0, y2 = 0, h1 = 0, h2 = 0, z1 = 0, z2 = 0;\n      for (let i = 0; i < length; i++) {\n        const x = samples[i];\n        if (!Number.isFinite(x)) throw new RangeError('audio-input');\n        peak = Math.max(peak, Math.abs(x)); squares += x * x;\n        const w = waveform[Math.min(waveform.length - 1, Math.floor(i * waveform.length / length))];\n        w.min = Math.min(w.min, x); w.max = Math.max(w.max, x);\n        const y = shelf[0] * x + shelf[1] * x1 + shelf[2] * x2 - shelf[3] * y1 - shelf[4] * y2;\n        x2 = x1; x1 = x; y2 = y1; y1 = y;\n        const z = hp[0] * y + hp[1] * h1 + hp[2] * h2 - hp[3] * z1 - hp[4] * z2;\n        h2 = h1; h1 = y; z2 = z1; z1 = z;\n        bins[Math.floor(i / hop)] += z * z;\n        for (const taps of phases) {\n          let interpolated = 0;\n          for (const t of taps) {\n            const at = i + t.j;\n            if (at >= 0 && at < length) interpolated += samples[at] * t.w;\n          }\n          truePeak = Math.max(truePeak, Math.abs(interpolated));\n        }\n      }\n    }\n    const blocks = [];\n    for (let i = 0; i < bins.length; i++) {\n      if (length >= hop * 4 && (i + 4) * hop > length) break;\n      const count = Math.min(length, (i + 4) * hop) - i * hop;\n      const energy = (bins[i] + (bins[i + 1] || 0) + (bins[i + 2] || 0) + (bins[i + 3] || 0)) / count;\n      if (-0.691 + 10 * Math.log10(energy) >= -70) blocks.push(energy);\n      if (length < hop * 4) break;\n    }\n    const mean = values => values.reduce((a, b) => a + b, 0) / values.length;\n    const preliminary = blocks.length ? mean(blocks) : 0;\n    const gated = blocks.filter(e => e >= preliminary * 0.1);\n    const rms = Math.sqrt(squares / (length * channels.length));\n    return { duration: length / sampleRate, sampleRate, channels: channels.length, peakDbfs: db(peak), rmsDbfs: db(rms),\n      truePeakDbtp: db(Math.max(peak, truePeak)), integratedLufs: channels.length > 2 ? null : gated.length ? -0.691 + 10 * Math.log10(mean(gated)) : -Infinity,\n      dynamicRangeDb: rms > 0 ? db(peak) - db(rms) : 0, waveform };\n  }\n  return { parseSubtitles, toSrt, planShots, analyzeAudio, clock, frameClock };\n})();\nself.onmessage = event => { try { self.postMessage(StudioCore.analyzeAudio(event.data.channels, event.data.sampleRate)); } catch { self.postMessage({ error: true }); } };\n");
