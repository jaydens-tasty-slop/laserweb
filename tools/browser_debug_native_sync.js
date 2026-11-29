(() => {
  // Synthetic localhost fixtures only. Never record pixels or PCM: retain
  // bounded pulse times and frame counts to compare browser A/V presentation.
  if (!['127.0.0.1', '::1', '[::1]'].includes(location.hostname)) throw Error('Sync probe requires a local synthetic fixture');
  if (globalThis.__laserwebNativeSync) return {installed: true};
  const video = document.querySelector('#native-video');
  const context = new AudioContext({latencyHint: 'interactive'});
  const source = context.createMediaElementSource(video);
  const observer = context.createScriptProcessor(256, 2, 2);
  const pixel = new OffscreenCanvas(1, 1), raster = pixel.getContext('2d', {willReadFrequently: true});
  const audio = [], pictures = [];
  let callback = null, stopped = false, previousWhite = false, lastPulse = -Infinity;
  let frames = 0, lastPresentation = null, pacedFrames = 0, pacedMS = 0;
  const keep = (array, value) => {array.push(value); if (array.length > 64) array.shift();};
  observer.onaudioprocess = event => {
    const input = event.inputBuffer, output = event.outputBuffer;
    for (let i = 0; i < output.numberOfChannels; i++) output.copyToChannel(input.getChannelData(i), i);
    const samples = input.getChannelData(0);
    let onset = -1;
    for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) > 0.01) {onset = i; break;}
    const audioTime = event.playbackTime + Math.max(0, onset) / context.sampleRate;
    if (onset < 0 || !Number.isFinite(audioTime) || audioTime - lastPulse < 0.5) return;
    lastPulse = audioTime;
    const mapping = context.getOutputTimestamp?.(), now = performance.now();
    if (!(mapping?.performanceTime > 0) || Math.abs(now - mapping.performanceTime) > 1000) return;
    keep(audio, {mediaTime: video.currentTime,
      outputTime: mapping.performanceTime + (audioTime - mapping.contextTime) * 1000});
  };
  function observe() {
    callback = video.requestVideoFrameCallback((_, metadata) => {
      callback = null;
      if (stopped) return;
      frames++;
      if (lastPresentation !== null && metadata.expectedDisplayTime - lastPresentation < 100) {
        pacedFrames++; pacedMS += metadata.expectedDisplayTime - lastPresentation;
      }
      lastPresentation = metadata.expectedDisplayTime;
      raster.drawImage(video, 0, 0, 1, 1);
      const data = raster.getImageData(0, 0, 1, 1).data;
      const white = (data[0] + data[1] + data[2]) / 3 > 230;
      if (white && !previousWhite) keep(pictures, {mediaTime: metadata.mediaTime, outputTime: metadata.expectedDisplayTime});
      previousWhite = white;
      observe();
    });
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    if (callback !== null) video.cancelVideoFrameCallback(callback);
    source.disconnect(); observer.disconnect(); observer.onaudioprocess = null;
    // MediaElementAudioSourceNode remains attached to this element. Restore
    // direct audio in the same context until the disposable page is closed.
    source.connect(context.destination);
  }
  source.connect(observer); observer.connect(context.destination);
  context.resume(); observe();
  addEventListener('pagehide', () => {stop(); source.disconnect(); context.close();}, {once:true});
  globalThis.__laserwebNativeSync = {
    stop,
    snapshot() {
      const pairs = [];
      for (const pulse of audio) {
        const matches = pictures.filter(p => p.mediaTime >= 0.9 && Math.abs(p.mediaTime - pulse.mediaTime) < 0.2);
        const picture = matches.sort((a,b) => Math.abs(a.mediaTime-pulse.mediaTime)-Math.abs(b.mediaTime-pulse.mediaTime))[0];
        if (picture) pairs.push({mediaTime:picture.mediaTime, milliseconds:picture.outputTime-pulse.outputTime});
      }
      const offsets = pairs.map(p => p.milliseconds).sort((a,b) => a-b);
      return {frames, displayFPS:pacedMS > 0 ? pacedFrames * 1000 / pacedMS : null,
        audioPulses:audio.length, videoPulses:pictures.length, pairs,
        medianMilliseconds:offsets.length ? offsets[Math.floor(offsets.length/2)] : null,
        minimumMilliseconds:offsets[0] ?? null, maximumMilliseconds:offsets.at(-1) ?? null,
        observer:'script-processor-256', clock:'audio-output-timestamp'};
    },
  };
  return {installed:true};
})()
