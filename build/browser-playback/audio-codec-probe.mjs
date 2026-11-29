// Self-contained so the same bounded workload can run in a dedicated Worker.
export async function encodePCM(codec = 'opus', roundTrip = false,
  {seconds = 60, realtime = false, channels = 2, signal = 'pulse'} = {}) {
  let encoder, decoder;
  try {
    const config = {codec, sampleRate: 48000, numberOfChannels: channels, bitrate: 128000};
    if (!(await AudioEncoder.isConfigSupported(config)).supported) {
      postMessage({available: false, codec});
      return;
    }
    const frames = 960, packets = seconds * 48000 / frames;
    let count = 0, bytes = 0, peakQueue = 0, error = null, previousTimestamp = -Infinity;
    let monotonic = true, description = null, decodedSamples = 0, decodedFrames = 0, peakDecodeQueue = 0;
    let submittedSamples = 0, creditWaiter = null, noiseState = 123456789;
    const wake = () => {const resolve=creditWaiter;creditWaiter=null;resolve?.();};
    if (roundTrip) decoder = new AudioDecoder({
      output(data) { decodedSamples += data.numberOfFrames; decodedFrames++; data.close(); wake(); },
      error(value) { error = value; wake(); },
    });
    const firstPackets = [];
    encoder = new AudioEncoder({
      output(chunk, metadata) {
        count++; bytes += chunk.byteLength;
        monotonic &&= chunk.timestamp >= previousTimestamp;
        previousTimestamp = chunk.timestamp;
        if (firstPackets.length < 3) firstPackets.push({timestamp: chunk.timestamp, duration: chunk.duration, bytes: chunk.byteLength});
        if (metadata?.decoderConfig) {
          const config = metadata.decoderConfig;
          const header = config.description ? new Uint8Array(config.description) : null;
          description = {codec: config.codec, sampleRate: config.sampleRate, numberOfChannels: config.numberOfChannels,
            descriptionBytes: header?.byteLength ?? 0,
            preSkipSamples: config.codec === 'opus' && header?.byteLength >= 12 ? header[10] + 256 * header[11] : null};
          decoder?.configure(config);
        }
        if (decoder) { decoder.decode(chunk); peakDecodeQueue = Math.max(peakDecodeQueue, decoder.decodeQueueSize); }
      },
      error(value) { error = value; wake(); },
    });
    encoder.configure(config);
    const started = performance.now();
    for (let packet = 0; packet < packets; packet++) {
      if (error) throw error;
      if (realtime) {
        const delay = started + packet * 20 - performance.now();
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      }
      while (encoder.encodeQueueSize >= 8) await new Promise(resolve => encoder.addEventListener('dequeue', resolve, {once: true}));
      while (decoder?.decodeQueueSize >= 8) await new Promise(resolve => decoder.addEventListener('dequeue', resolve, {once: true}));
      // QueueSize tracks codec acceptance, not decoded output. Bound the total
      // round trip too, including packets buffered by an asynchronous encoder.
      while (roundTrip && submittedSamples-decodedSamples >= 16*frames) {
        await new Promise(resolve => {creditWaiter=resolve;});
        if(error)throw error;
      }
      const planes = new Float32Array(frames * channels);
      for (let sample = 0; sample < frames; sample++) {
        const time = (packet * frames + sample) / 48000;
        noiseState=(Math.imul(noiseState,1664525)+1013904223)>>>0;
        const value = signal==='complex'
          ? 0.04*Math.sin(2*Math.PI*191*time)+0.04*Math.sin(2*Math.PI*773*time)+
            0.04*Math.sin(2*Math.PI*2309*time)+0.04*Math.sin(2*Math.PI*6113*time)+
            0.025*(noiseState/2147483648-1)
          : time % 1 < 0.1 ? 0.15 * Math.sin(2 * Math.PI * 880 * time) : 0;
        for (let channel = 0; channel < channels; channel++) planes[channel * frames + sample] = value;
      }
      const data = new AudioData({format: 'f32-planar', sampleRate: 48000, numberOfChannels: channels,
        numberOfFrames: frames, timestamp: packet * 20000, data: planes});
      try { encoder.encode(data); submittedSamples+=frames;peakQueue = Math.max(peakQueue, encoder.encodeQueueSize); }
      finally { data.close(); }
    }
    await encoder.flush();
    if (decoder) await decoder.flush();
    if (error) throw error;
    const elapsed = (performance.now() - started) / 1000;
    if (roundTrip && decodedSamples < 48000 * (seconds - 0.1)) throw Error('Audio round trip did not decode the expected duration');
    postMessage({available: true, codec, channels, seconds, realtime, signal, inputPackets: packets, outputPackets: count,
      bytes, peakQueue, elapsed, realtimeMultiple: seconds / elapsed, monotonic, firstPackets, description,
      roundTrip: roundTrip ? {decodedFrames, decodedSamples, seconds: decodedSamples / 48000, peakDecodeQueue} : null});
  } catch (error) { postMessage({error: error.message}); }
  finally {
    try { encoder?.close(); } catch (_) { /* an error callback may already have closed the codec */ }
    try { decoder?.close(); } catch (_) { /* an error callback may already have closed the codec */ }
  }
}
