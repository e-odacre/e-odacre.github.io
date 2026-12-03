import { cleanArticle, toParts, STYLES, promptFor, parseDialogue, parseLesson } from './read-to-me-text.js';
import { listen, dropperHelp } from './read-to-me-dropper.js';

const $ = id => document.getElementById(id);
const RATE = 24000, AHEAD = 8;

// Depth labels come from measuring each voice.
const VOICES = {
  am_michael: 'Michael, deep and steady', am_onyx: 'Onyx, deepest', bm_lewis: 'Lewis, deepest, British', am_puck: 'Puck, deep',
  am_fenrir: 'Fenrir, middle', bm_george: 'George, middle, British', af_nicole: 'Nicole, middle, unhurried',
  bf_emma: 'Emma, higher, British', af_heart: 'Heart, higher', af_bella: 'Bella, higher',
};

// ---------- Settings ----------
const FIELDS = ['voice', 'student', 'pace', 'pause', 'depth', 'dark'];
const defaults = { voice: 'am_michael', student: 'af_heart', pace: 1, pause: 0.3, depth: 0, dark: false };
function show(values) { for (const f of FIELDS) if (f in values) f === 'dark' ? $(f).checked = values[f] : $(f).value = values[f]; }
function read() { return { voice: $('voice').value, student: $('student').value, pace: +$('pace').value, pause: +$('pause').value, depth: +$('depth').value, dark: $('dark').checked }; }
for (const id of ['voice', 'student']) for (const [value, label] of Object.entries(VOICES)) $(id).add(new Option(label, value));
let saved = {};
try { saved = JSON.parse(localStorage.getItem('read-to-me')) || {}; } catch { /* use the defaults */ }
show({ ...defaults, ...saved });

// ---------- Speech ----------
const workers = [], jobs = [];
const wanted = Math.max(1, Math.min(3, Math.floor((navigator.hardwareConcurrency || 2) / 4)));
let broken = '';

function addWorker() {
  const w = new Worker('read-to-me-speech.js', { type: 'module' });
  const me = { w, job: null, ready: false };
  workers.push(me);
  const fail = message => {
    if (me.job) { me.job.reject(new Error(message)); me.job = null; }
    if (me.ready) return feed();
    w.terminate(); workers.splice(workers.indexOf(me), 1);
    if (workers.length) return; // the others carry on
    broken = `The voice could not load (${message}). Check your connection, then press Start again.`;
    jobs.splice(0).forEach(j => j.reject(new Error(broken)));
  };
  w.onerror = e => fail(e.message || 'download failed');
  w.onmessage = ({ data }) => {
    if (data.progress !== undefined) { if (workers[0] === me) say(`Loading the voice: ${Math.round(data.progress * 100)}%`); return; }
    if (data.error) return fail(data.error);
    if (data.ready) { me.ready = true; if (workers.length < wanted) addWorker(); } // one at a time, so the model downloads once
    else { me.job.resolve(data.audio); me.job = null; }
    feed();
  };
  w.postMessage({});
}

function feed() {
  for (const me of workers) {
    if (!me.ready || me.job || !jobs.length) continue;
    jobs.sort((a, b) => a.order() - b.order());
    me.job = jobs.shift();
    me.w.postMessage({ text: me.job.text, voice: me.job.voice, speed: me.job.speed });
  }
}

// Cancelled jobs end quietly: their owners check the version before showing an error.
const cancelJobs = () => jobs.splice(0).forEach(j => j.reject(new Error('')));

function synth(text, voice, speed, order) {
  if (!workers.length) { broken = ''; say('Loading the voice…'); addWorker(); }
  return new Promise((resolve, reject) => { jobs.push({ text, voice, speed, order, resolve, reject }); feed(); });
}

// Playing slower also lowers the voice, so the speech is made faster first to keep the pace.
async function speak(text, speaker, last, order) {
  const s = read(), shift = 2 ** (s.depth / 12);
  const pcm = await synth(text, speaker ? s.student : s.voice, s.pace / shift, order);
  const gap = s.pause * (last ? 1.6 : 0.6) + (s.dark ? 0.25 : 0);
  const ctx = new OfflineAudioContext(1, Math.ceil(pcm.length / shift + gap * RATE), RATE);
  const buffer = ctx.createBuffer(1, pcm.length, RATE);
  buffer.copyToChannel(pcm, 0);
  const source = new AudioBufferSourceNode(ctx, { buffer, playbackRate: shift });
  if (s.dark) {
    const low = new BiquadFilterNode(ctx, { type: 'lowshelf', frequency: 180, gain: 4 });
    const soft = new BiquadFilterNode(ctx, { type: 'lowpass', frequency: 6000 });
    const room = ctx.createBuffer(1, RATE * 1.4, RATE), r = room.getChannelData(0);
    for (let i = 0; i < r.length; i++) r[i] = (Math.random() * 2 - 1) * (1 - i / r.length) ** 4;
    source.connect(low).connect(soft);
    soft.connect(new GainNode(ctx, { gain: 0.8 })).connect(ctx.destination);
    soft.connect(new ConvolverNode(ctx, { buffer: room })).connect(new GainNode(ctx, { gain: 0.22 })).connect(ctx.destination);
  } else source.connect(ctx.destination);
  source.start();
  return Int16Array.from((await ctx.startRendering()).getChannelData(0), v => Math.max(-1, Math.min(1, v)) * 32767);
}

function wav(chunks) {
  const size = chunks.reduce((n, c) => n + c.byteLength, 0), h = new DataView(new ArrayBuffer(44));
  const word = (at, s) => [...s].forEach((c, i) => h.setUint8(at + i, c.charCodeAt(0)));
  word(0, 'RIFF'); h.setUint32(4, 36 + size, true); word(8, 'WAVEfmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, RATE, true); h.setUint32(28, RATE * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); word(36, 'data'); h.setUint32(40, size, true);
  return new Blob([h, ...chunks], { type: 'audio/wav' });
}

// ---------- Player ----------
const audio = $('audio');
let parts = [], at = -1, waiting = false, version = 0, need = 1, exporting = false, playingPreview = false;
const say = message => { $('status').textContent = message; };

function reset() {
  version++;
  cancelJobs();
  parts.forEach(p => p.url && URL.revokeObjectURL(p.url));
  parts = []; at = -1; waiting = false; exporting = false; playingPreview = false;
  audio.pause(); audio.removeAttribute('src');
  $('script').replaceChildren(); $('answer-form').hidden = true; $('judge').hidden = true;
  buttons();
}

function buttons() {
  $('back').disabled = at <= 0;
  $('next').disabled = at < 0 || at >= parts.length - 1;
  $('download').disabled = !parts.length || exporting;
}

function add(newParts, label) {
  const names = ['Teacher', 'Student'];
  let p, key;
  for (const part of newParts) {
    if (part.paragraph !== key) {
      key = part.paragraph;
      p = document.createElement('p');
      if (label) { const who = document.createElement('span'); who.className = 'who'; who.textContent = names[part.speaker]; p.append(who); }
      $('script').append(p);
    }
    part.el = document.createElement('span');
    part.el.className = 'part';
    part.el.textContent = part.text;
    part.el.onclick = () => play(parts.indexOf(part));
    p.append(part.el, ' ');
    parts.push(part);
  }
  buttons();
}

async function make(part) {
  if (part.url || part.busy) return;
  part.busy = true;
  const v = version;
  try {
    const i = () => { const n = parts.indexOf(part); return n < at ? n + 1e6 : n; };
    const pcm = await speak(part.text, part.speaker, part.last, i);
    if (v !== version) return;
    part.pcm = pcm; part.url = URL.createObjectURL(wav([pcm]));
    if (waiting && enough()) play(at);
    if (exporting) finishDownload();
  } catch (e) { if (v === version) { waiting = false; exporting = false; buttons(); say(e.message); } }
  finally { if (v === version) part.busy = false; }
}

const enough = () => parts.slice(at, at + need).every(p => p.url);

// A few parts are made before the first one plays, so it does not stop again soon after.
function play(i, buffer = 1) {
  if (!parts[i]) return;
  need = buffer;
  playingPreview = false;
  at = i;
  parts.forEach((p, n) => p.el.classList.toggle('now', n === i));
  const box = $('script'), el = parts[i].el;
  if (box.scrollHeight > box.clientHeight) box.scrollTo({ top: el.offsetTop - box.offsetTop - box.clientHeight / 3, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  buttons();
  waiting = !enough();
  if (waiting) { audio.pause(); say(workers.some(w => w.ready) ? 'Making the speech…' : 'Loading the voice…'); }
  else { say(''); audio.src = parts[i].url; audio.play().catch(() => say('Press play to listen.')); }
  parts.slice(i, i + AHEAD).forEach(make);
}

audio.onended = () => {
  if (playingPreview) return;
  if (at < parts.length - 1) return play(at + 1);
  say($('answer-form').hidden && $('judge').hidden ? 'Finished.' : '');
};
$('back').onclick = () => play(at - 1);
$('next').onclick = () => play(at + 1);

// New voice settings apply from the next part on.
for (const f of FIELDS) $(f).addEventListener('change', () => {
  try { localStorage.setItem('read-to-me', JSON.stringify(read())); } catch { /* not saved */ }
  version++;
  cancelJobs();
  exporting = false;
  parts.forEach((p, i) => { p.busy = false; if (i !== at || waiting) { if (p.url) URL.revokeObjectURL(p.url); p.url = p.pcm = null; } });
  if (at >= 0) parts.slice(at, at + AHEAD).forEach(make);
  buttons();
});

$('download').onclick = () => { exporting = true; buttons(); parts.forEach(make); finishDownload(); };
function finishDownload() {
  const ready = parts.filter(p => p.pcm).length;
  if (ready < parts.length) return say(`Making the file: ${ready} of ${parts.length} parts`);
  exporting = false; buttons(); say('Downloaded.');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(wav(parts.map(p => p.pcm)));
  a.download = 'read-to-me.wav';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

$('preview').onclick = async () => {
  const button = $('preview');
  button.disabled = true;
  try {
    const pcm = await speak('The house had been empty for eleven years. Nobody in the village would say why.', 0, true, () => -1);
    waiting = false; playingPreview = true;
    audio.src = URL.createObjectURL(wav([pcm]));
    say('');
    await audio.play();
  } catch (e) { say(e.message); }
  button.disabled = false;
};

// ---------- Reading ----------
$('fetch-form').onsubmit = async e => {
  e.preventDefault();
  const status = $('reading-status'), button = e.submitter || $('fetch-form').querySelector('button');
  button.disabled = true; status.textContent = 'Getting the text…';
  try {
    const url = new URL($('link').value);
    if (!/^https?:$/.test(url.protocol)) throw new Error();
    const res = await fetch(`https://r.jina.ai/${url.href}`, { signal: AbortSignal.timeout(45000) });
    if (!res.ok) throw new Error();
    const { title, text } = cleanArticle(await res.text());
    if (text.length < 200) throw new Error();
    $('text').value = title && !text.startsWith(title) ? `${title}\n\n${text}` : text;
    status.textContent = `Got about ${Math.round(text.split(/\s+/).length / 150)} minutes of reading. Cut anything you don't want to hear.`;
  } catch { status.textContent = 'That page could not be read. Open it, copy the text and paste it below.'; }
  button.disabled = false;
};

// ---------- Style ----------
for (const [key, s] of Object.entries(STYLES)) {
  const label = document.createElement('label'), input = document.createElement('input'), note = document.createElement('span');
  label.className = 'style';
  Object.assign(input, { type: 'radio', name: 'style', value: key, checked: key === 'read' });
  note.textContent = s.note;
  label.append(input, s.label, note);
  $('styles').append(label);
}
const style = () => document.querySelector('input[name=style]:checked').value;
$('styles').onchange = () => { $('claude').hidden = style() === 'read'; $('student-row').hidden = style() !== 'podcast'; $('reply').value = ''; $('copy').textContent = 'Copy prompt'; };
$('copy').onclick = async () => {
  if (!$('text').value.trim()) return say('Add the reading first.');
  try { await navigator.clipboard.writeText(promptFor(style(), $('text').value)); $('copy').textContent = 'Copied'; }
  catch { say('The browser blocked copying. Allow clipboard access and try again.'); }
};

$('start').onclick = () => {
  try {
    const kind = style(), source = $(kind === 'read' ? 'text' : 'reply').value.trim();
    if (!source) throw new Error(kind === 'read' ? 'Add the reading first.' : 'Paste Claude\'s answer first.');
    if (kind === 'typed') return startLesson(parseLesson(source));
    const list = kind === 'podcast' ? parseDialogue(source) : toParts(source);
    if (!list.length) throw new Error('There is nothing to read in that text.');
    reset(); add(list, kind === 'podcast'); play(0, 3);
  } catch (e) { say(e.message); }
};

// ---------- Typed lesson ----------
let lesson, step, easier;
function tell(text) { const from = parts.length; add(toParts(text).map(p => ({ ...p, paragraph: `${from}-${p.paragraph}` }))); play(from); }
function note(text) { const p = document.createElement('p'); p.className = 'mine'; p.textContent = text; $('script').append(p); }
function startLesson(l) { reset(); lesson = l; step = 0; easier = false; ask(l.intro); }
function ask(before = '') {
  const s = lesson.steps[step];
  if (!s) { $('judge').hidden = true; return tell(lesson.recap || 'That is the end of the lesson.'); }
  tell(`${before || ''}\n${easier ? s.simpler : s.question}`);
  $('answer').value = ''; $('answer-form').hidden = false; $('judge').hidden = true;
  $('hint').hidden = easier || !s.hint;
}
$('hint').onclick = () => { $('hint').hidden = true; tell(lesson.steps[step].hint); };
$('answer-form').onsubmit = e => {
  e.preventDefault();
  const s = lesson.steps[step];
  note($('answer').value);
  $('answer-form').hidden = true; $('judge').hidden = false;
  tell(easier ? s.simplerAnswer || s.answer : s.answer);
};
$('got').onclick = () => { step++; easier = false; ask(); };
$('missed').onclick = () => { if (!easier && lesson.steps[step].simpler) easier = true; else { step++; easier = false; } ask(); };

// ---------- Voice dropper ----------
$('dropper-status').textContent = dropperHelp();
$('open-voice').onclick = () => {
  try { const u = new URL($('voice-link').value); if (!/^https?:$/.test(u.protocol)) throw 0; window.open(u.href, '_blank', 'noopener'); }
  catch { $('dropper-status').textContent = 'Paste a full link, starting with https://'; }
};
$('sample').onclick = async () => {
  const status = $('dropper-status'), button = $('sample');
  button.disabled = true; audio.pause(); status.textContent = 'Waiting for you to choose the sound…';
  try {
    const t = await listen(p => { status.textContent = `Listening: ${Math.round(p * 100)}%`; });
    show({
      ...{ deep: { voice: 'am_michael', depth: -2 }, middle: { voice: 'bm_george', depth: 0 }, high: { voice: 'af_heart', depth: 0 } }[t.depth],
      pace: { slow: 0.85, medium: 1, fast: 1.15 }[t.pace],
      pause: { short: 0.2, medium: 0.5, long: 0.9 }[t.pauses],
    });
    $('voice').dispatchEvent(new Event('change'));
    status.textContent = `Heard: ${t.depth} voice, ${t.pace} pace, ${t.pauses} pauses. The settings below now match.`;
  } catch (e) { status.textContent = e.name === 'NotAllowedError' ? `Nothing was shared. ${dropperHelp()}` : e.message; }
  button.disabled = false;
};
