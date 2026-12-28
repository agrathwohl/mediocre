// Runs one plugin made by build.sh inside an AudioWorklet. The page half is studio-ui/src/lib/plugin.js.
// Messages in: ['on', time, key, velocity], ['off', time, key], ['knob', index, value], ['quiet']. Messages out: [rms, onset, morph] about 30 times a second.
registerProcessor('mediocre-plugin', class extends AudioWorkletProcessor {
  constructor({ processorOptions: { bytes, samples } }) {
    super(); const module = new WebAssembly.Module(bytes), imports = {}; for (const i of WebAssembly.Module.imports(module)) (imports[i.module] ??= {})[i.name] = () => 0;
    const x = this.x = new WebAssembly.Instance(module, imports).exports; x._initialize?.();
    samples.forEach((s, zone) => { const at = x.sample(zone, s.data.length / s.channels, s.channels, s.rate); new Float32Array(x.memory.buffer, at, s.data.length).set(s.data); });
    x.start(sampleRate); this.side = !!x.hasSide(); this.events = []; this.count = 0;
    this.port.onmessage = ({ data: m }) => { if (m[0] === 'knob') x.knob(m[1], m[2]); else if (m[0] === 'quiet') { this.events = []; x.midi(0xb0, 123, 0); } else { this.events.push(m); this.events.sort((a, b) => a[1] - b[1]); } };
    this.port.postMessage('ready');
  }
  process(inputs, outputs) {
    const x = this.x, n = outputs[0][0].length, end = currentTime + n / sampleRate, input = inputs[0], key = inputs[1];
    while (this.events.length && this.events[0][1] < end) { const [what, , k, v] = this.events.shift(); what === 'on' ? x.midi(0x90, k, Math.max(1, Math.round(v * 127))) : x.midi(0x80, k, 0); }
    const heap = new Float32Array(x.memory.buffer), put = (i, from) => { const at = x.buffer(i) >> 2; from ? heap.set(from, at) : heap.fill(0, at, at + n); };
    put(0, input?.[0]); put(1, input?.[1] ?? input?.[0]); if (this.side) { put(2, key?.[0]); put(3, key?.[1] ?? key?.[0]); }
    x.run(n, 1); const after = new Float32Array(x.memory.buffer);
    outputs[0].forEach((o, c) => o.set(after.subarray(x.buffer(4 + Math.min(c, 1)) >> 2, (x.buffer(4 + Math.min(c, 1)) >> 2) + n)));
    if (++this.count % 12 === 0) this.port.postMessage([x.rms(), x.onset(), x.morph()]);
    return true;
  }
});
