// Voice dropper: listens to a playing voice for a few seconds and reports three rough traits.
// It keeps no recording and no fingerprint, so it can describe a style but cannot copy a voice.

const SECONDS = 20;

const canShareTab = () => !!navigator.mediaDevices?.getSupportedConstraints?.().suppressLocalAudioPlayback;

// Chrome and similar browsers share a tab's sound. Firefox cannot, but on Linux it can listen to the speakers.
export const dropperHelp = () => canShareTab()
  ? 'Play the video, then choose its tab and turn on "Also share tab audio".'
  : 'Play the video, then choose the input named "Monitor of…" so it hears your speakers, not your microphone.';

export async function listen(onProgress) {
  if (!navigator.mediaDevices) throw new Error('This browser cannot listen to sound here.');
  const stream = canShareTab()
    ? await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { suppressLocalAudioPlayback: false } })
    : await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  const stop = () => stream.getTracks().forEach(t => t.stop());
  if (!stream.getAudioTracks().length) { stop(); throw new Error('No sound was shared. Try again and turn on "Also share tab audio".'); }

  const ctx = new AudioContext();
  try {
    await ctx.resume();
    const code = 'registerProcessor("tap",class extends AudioWorkletProcessor{process(i){if(i[0][0])this.port.postMessage(i[0][0].slice());return true}})';
    const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const tap = new AudioWorkletNode(ctx, 'tap');
    const mute = new GainNode(ctx, { gain: 0 });
    ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(tap).connect(mute).connect(ctx.destination);

    const samples = new Float32Array(SECONDS * ctx.sampleRate);
    let n = 0;
    await new Promise((resolve, reject) => {
      const limit = setTimeout(() => reject(new Error('No sound came through. Check that the video is playing.')), (SECONDS + 10) * 1000);
      stream.getAudioTracks()[0].onended = () => { clearTimeout(limit); reject(new Error('Sharing stopped before the sample was finished.')); };
      tap.port.onmessage = ({ data }) => {
        samples.set(data.subarray(0, samples.length - n), n);
        n = Math.min(samples.length, n + data.length);
        onProgress?.(n / samples.length);
        if (n === samples.length) { clearTimeout(limit); tap.port.onmessage = null; resolve(); }
      };
    });
    return describe(samples, ctx.sampleRate);
  } finally {
    stop();
    ctx.close();
  }
}

const median = a => a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : 0;

export function measure(input, inputRate) {
  // Average down to about 8 kHz: enough for pitch and rhythm, and quick to work through.
  const step = Math.max(1, Math.round(inputRate / 8000)), rate = inputRate / step;
  const x = new Float32Array(Math.floor(input.length / step));
  for (let i = 0; i < x.length; i++) { let s = 0; for (let j = 0; j < step; j++) s += input[i * step + j]; x[i] = s / step; }

  const hop = Math.round(rate / 100), size = Math.round(rate * 0.05), frames = Math.floor((x.length - size) / hop);
  const level = new Float32Array(Math.max(0, frames));
  for (let f = 0; f < frames; f++) { let s = 0; for (let i = 0; i < size; i++) s += x[f * hop + i] ** 2; level[f] = Math.sqrt(s / size); }
  const sorted = [...level].sort((a, b) => a - b);
  const loud = sorted[Math.floor(frames * 0.9)] || 0, floor = sorted[Math.floor(frames * 0.05)] || 0;
  if (loud < 0.003) return null;
  const gate = floor + (loud - floor) * 0.12;

  // Depth: the repeat rate of the sound in voiced frames.
  const pitches = [], lo = Math.floor(rate / 350), hi = Math.ceil(rate / 60);
  for (let f = 0; f < frames; f += 3) {
    if (level[f] < gate * 2) continue;
    const at = f * hop, scores = [];
    let best = 0;
    for (let lag = lo; lag <= hi && at + size + lag < x.length; lag++) {
      let ab = 0, aa = 0, bb = 0;
      for (let i = 0; i < size; i++) { const a = x[at + i], b = x[at + i + lag]; ab += a * b; aa += a * a; bb += b * b; }
      const r = ab / Math.sqrt(aa * bb + 1e-12);
      scores.push(r);
      if (r > best) best = r;
    }
    if (best < 0.75) continue;
    // The shortest strong repeat, so one deep cycle is not mistaken for two.
    const k = scores.findIndex((r, i) => r > best * 0.92 && r >= (scores[i - 1] ?? -1) && r >= (scores[i + 1] ?? -1));
    if (k >= 0) pitches.push(rate / (lo + k));
  }

  // Pauses: quiet stretches longer than a quarter of a second, between speech.
  const gaps = [];
  let quiet = 0, started = false;
  for (const l of level) {
    if (l < gate) { quiet++; continue; }
    if (started && quiet > 25) gaps.push(quiet / 100);
    quiet = 0; started = true;
  }

  // Pace: beats in the loudness, roughly one per syllable, per second with pauses counted.
  const smooth = level.map((_, f) => { let s = 0, n = 0; for (let k = -3; k <= 3; k++) if (level[f + k] !== undefined) { s += level[f + k]; n++; } return s / n; });
  let beats = 0, dip = 0, first = 0, last = -99;
  for (let f = 1; f < frames - 1; f++) {
    dip = Math.min(dip, smooth[f]);
    if (smooth[f] > gate && smooth[f] >= smooth[f - 1] && smooth[f] > smooth[f + 1] && smooth[f] - dip > loud * 0.08 && f - last > 7) { beats++; first ||= f; last = f; dip = smooth[f]; }
  }
  return { pitch: median(pitches), pause: median(gaps), beats: beats / Math.max(1, (last - first) / 100) };
}

const band = (value, low, high, names) => names[value < low ? 0 : value < high ? 1 : 2];

export function describe(samples, rate) {
  const m = measure(samples, rate);
  if (!m || !m.pitch) throw new Error('No clear voice was heard. Choose a part with speech and little music.');
  return {
    depth: band(m.pitch, 115, 165, ['deep', 'middle', 'high']),
    pace: band(m.beats, 3.45, 4, ['slow', 'medium', 'fast']),
    pauses: band(m.pause, 0.45, 0.8, ['short', 'medium', 'long']),
  };
}
