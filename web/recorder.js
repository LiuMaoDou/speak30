export async function recorder() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  let ctx,
    node,
    source,
    parts = [];
  function stop() {
    stream.getTracks().forEach((t) => t.stop());
    node?.disconnect();
    source?.disconnect();
    ctx?.close();
  }
  try {
    ctx = new AudioContext();
    await ctx.resume();
    await ctx.audioWorklet.addModule(new URL("./input.js", import.meta.url));
    source = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, "mono");
    let complete;
    const drained = new Promise((ok) => {
      complete = ok;
    });
    node.port.onmessage = (e) => {
      if (e.data === null) complete();
      else parts.push(e.data);
    };
    source.connect(node).connect(ctx.destination);
    return {
      stop,
      finish: async () => {
        const rate = ctx.sampleRate;
        node.port.postMessage("finish");
        await Promise.race([drained, new Promise((ok) => setTimeout(ok, 250))]);
        stop();
        const n = parts.reduce((sum, x) => sum + x.length, 0);
        if (n < rate * 0.25) throw Error("录音过短，请再试一次");
        const dest = new OfflineAudioContext(
            1,
            Math.round((n * 16000) / rate),
            16000,
          ),
          buf = dest.createBuffer(1, n, rate);
        let i = 0;
        for (const p of parts) {
          buf.copyToChannel(p, 0, i);
          i += p.length;
        }
        parts = [];
        const src = dest.createBufferSource();
        src.buffer = buf;
        src.connect(dest.destination);
        src.start();
        const samples = (await dest.startRendering()).getChannelData(0);
        const ab = new ArrayBuffer(samples.length * 2 + 44),
          v = new DataView(ab);
        const word = (i, s) =>
          [...s].forEach((c, j) => v.setUint8(i + j, c.charCodeAt(0)));
        const u32 = (i, n) => v.setUint32(i, n, true),
          u16 = (i, n) => v.setUint16(i, n, true);
        word(0, "RIFF");
        u32(4, ab.byteLength - 8);
        word(8, "WAVEfmt ");
        u32(16, 16);
        u16(20, 1);
        u16(22, 1);
        u32(24, 16000);
        u32(28, 32000);
        u16(32, 2);
        u16(34, 16);
        word(36, "data");
        u32(40, ab.byteLength - 44);
        let peak = 0;
        samples.forEach((s, i) => {
          peak = Math.max(peak, Math.abs(s));
          v.setInt16(44 + 2 * i, Math.max(-1, Math.min(1, s)) * 32767, true);
        });
        if (peak < 0.004) throw Error("没有听到声音，请检查麦克风");
        return new Blob([ab], { type: "audio/wav" });
      },
    };
  } catch (err) {
    stop();
    throw err;
  }
}
