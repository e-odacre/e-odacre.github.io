// Background worker: turns text into speech on this device. The voice model (92 MB) downloads once, then the browser keeps it.
import { KokoroTTS } from 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js';

let tts;
onmessage = async ({ data }) => {
  try {
    if (!tts) {
      tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', {
        dtype: 'q8', device: 'wasm',
        progress_callback: p => { if (p.status === 'progress' && p.file?.endsWith('.onnx')) postMessage({ progress: p.loaded / p.total }); },
      });
      return postMessage({ ready: true });
    }
    const { audio } = await tts.generate(data.text, { voice: data.voice, speed: data.speed });
    postMessage({ audio }, [audio.buffer]);
  } catch (e) { postMessage({ error: e.message || String(e) }); }
};
