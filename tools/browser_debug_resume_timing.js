(() => {
  globalThis.laserwebResumeTiming?.stop();
  const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  const clocks = [], sources = [], messages = [], controls = [];
  const restores = [], workers = new Map();
  let context = null, stopped = false;
  const append = (rows, value, limit) => { rows.push(value); if (rows.length > limit) rows.shift(); };
  const clock = extra => ({at: performance.now(), contextTime: context?.currentTime,
    state: context?.state, ...extra});
  const patch = (prototype, name, wrap) => {
    const descriptor = prototype && Object.getOwnPropertyDescriptor(prototype, name);
    if (typeof descriptor?.value !== "function") return;
    const wrapped = wrap(descriptor.value);
    Object.defineProperty(prototype, name, {...descriptor, value: wrapped});
    restores.push(() => {
      if (prototype[name] === wrapped) Object.defineProperty(prototype, name, descriptor);
    });
  };
  for (const name of ["suspend", "resume"]) {
    patch(Context?.prototype, name, original => function (...args) {
      context = this;
      append(controls, clock({operation: name, phase: "called"}), 128);
      const result = original.apply(this, args);
      Promise.resolve(result).then(() => {
        if (!stopped) append(controls, clock({operation: name, phase: "resolved"}), 128);
      }, error => {
        if (!stopped) append(controls, clock({operation: name, phase: "rejected", error: error.name}), 128);
      });
      return result;
    });
  }
  patch(globalThis.AudioBufferSourceNode?.prototype, "start", original => function (...args) {
    context = this.context;
    const started = clock({scheduledTime: args[0], duration: this.buffer?.duration});
    append(sources, started, 512);
    return original.apply(this, args);
  });
  patch(globalThis.Worker?.prototype, "postMessage", original => function (message, ...args) {
    if (message?.type === "dvd-playback-pause" || message?.type === "dvd-playback-resume" ||
        message?.type === "dvd-playback-credit") {
      if (!workers.has(this)) {
        const listener = event => {
          const value = event.data;
          if (value?.type === "dvd-audio-frame") {
            append(messages, clock({direction: "received", type: value.type,
              ptsSeconds: value.ptsSeconds}), 768);
          } else if (value?.type === "dvd-playback-state") {
            append(controls, clock({direction: "received", type: value.type,
              playback: value.state}), 128);
          }
        };
        this.addEventListener("message", listener);
        workers.set(this, listener);
      }
      const row = clock({direction: "sent", type: message.type, kind: message.kind});
      if (message.type !== "dvd-playback-credit") append(controls, row, 128);
      else if (message.kind === "audio") append(messages, row, 768);
    }
    return original.call(this, message, ...args);
  });
  const timer = setInterval(() => append(clocks, clock({button:
    document.querySelector("#play-dvd")?.dataset.state}), 256), 100);
  const expiry = setTimeout(() => globalThis.laserwebResumeTiming?.stop(), 60000);
  globalThis.laserwebResumeTiming = {clocks, sources, messages, controls, stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    clearTimeout(expiry);
    restores.reverse().forEach(restore => restore());
    for (const [worker, listener] of workers) worker.removeEventListener("message", listener);
    workers.clear();
  }};
  return {recording: true, intervalMS: 100, captures: "Audio clock and scalar pause/resume timing"};
})()
