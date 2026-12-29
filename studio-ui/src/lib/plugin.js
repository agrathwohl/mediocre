// Loads one finished plugin and plays it in the browser. This is the plugin's own code, the same C++ the VST3 and CLAP are made from, not an imitation.
let ctx; export const wake = () => { ctx ??= new AudioContext({ latencyHint: 'interactive' }); ctx.resume(); return ctx; };   // the keys must answer at once, so this is not the sound card clock of the piece
let added; const up = '../worklet.js', worklet = () => import.meta.env.DEV ? '/worklet.js' : new URL(up, import.meta.url).href;   // next to the page's own files, so it is found from any page
export async function loadPlugin(folder) {
  const [spec, face] = await Promise.all(['plugin', 'face'].map((n) => fetch(`${folder}/${n}.json`).then((r) => { if (!r.ok) throw new Error(`${folder}: ${r.status}`); return r.json(); })));
  return { folder, spec, face };
}
export class Plugin {
  static async start({ folder, spec }) {
    const ctx = wake(); await (added ??= ctx.audioWorklet.addModule(worklet()));
    const [bytes, ...samples] = await Promise.all([fetch(`${folder}/plugin.wasm`).then((r) => r.arrayBuffer()), ...(spec.samples || []).map(async (s) => { const b = await ctx.decodeAudioData(await (await fetch(`${folder}/${s.file}`)).arrayBuffer()), data = new Float32Array(b.length * b.numberOfChannels); for (let c = 0; c < b.numberOfChannels; c++) b.getChannelData(c).forEach((v, i) => { data[i * b.numberOfChannels + c] = v; }); return { data, channels: b.numberOfChannels, rate: b.sampleRate }; })]);
    const p = new Plugin(); p.ctx = ctx; p.spec = spec; p.live = [0, 0, 0];
    p.node = new AudioWorkletNode(ctx, 'mediocre-plugin', { numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [2], processorOptions: { bytes, samples } });
    await new Promise((ok, no) => { p.node.onprocessorerror = no; p.node.port.onmessage = ({ data }) => data === 'ready' ? ok() : (p.live = data); });
    p.values = spec.knobs.map((k) => k.def); return p;
  }
  knob(i, v) { this.values[i] = v; this.node.port.postMessage(['knob', i, v]); }
  on(key, vel = .8, at = 0) { this.node.port.postMessage(['on', at, Math.round(key), vel]); }
  off(key, at = 0) { this.node.port.postMessage(['off', at, Math.round(key)]); }
  note(t, key, vel, len) { this.on(key, vel, t); this.off(key, t + len); }
  quiet() { this.node.port.postMessage(['quiet']); }
}
