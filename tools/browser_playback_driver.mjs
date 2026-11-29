#!/usr/bin/env node
// Drive only the isolated profile launched by browser_playback_probe.py.
// Node's built-in WebSocket speaks Chromium CDP or Firefox WebDriver BiDi.
const [browser, port, action, page, ...options] = process.argv.slice(2);
import {readFile} from 'node:fs/promises';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = performance.now() + 90000;
let socket;
let nextID = 0;
const pending = new Map();
const consoleDiagnostics = [];
function rememberDiagnostic(text) {
  if (typeof text !== 'string' || !text.startsWith('[LASERWEB media]')) return;
  consoleDiagnostics.push(text.slice(0, 480));
  if (consoleDiagnostics.length > 12) consoleDiagnostics.shift();
}

async function connect(url) {
  socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, {once: true});
    socket.addEventListener('error', reject, {once: true});
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.consoleAPICalled') {
      for (const argument of message.params.args) rememberDiagnostic(argument.value);
    }
    if (message.method === 'log.entryAdded') rememberDiagnostic(message.params.text);
    if (message.method === 'Target.attachedToTarget') {
      send('Runtime.enable', {}, message.params.sessionId).catch(() => {});
      send('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: false, flatten: true}, message.params.sessionId).catch(() => {});
    }
    const task = pending.get(message.id);
    if (!task) return;
    pending.delete(message.id);
    clearTimeout(task.timer);
    if (message.error) task.reject(new Error(message.message ?? message.error.message ?? message.error));
    else task.resolve(message.result);
  });
}
function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++nextID;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 10000);
    pending.set(id, {resolve, reject, timer});
    socket.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
  });
}
async function until(fn, label) {
  while (performance.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await wait(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

try {
  let context;
  if (browser === 'chromium') {
    const target = await until(async () => {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return targets.find(t => t.type === 'page' && t.url === page);
      } catch { return false; }
    }, 'Chromium page');
    await connect(target.webSocketDebuggerUrl);
    await send('Runtime.enable');
    await send('Target.setAutoAttach', {autoAttach: true, waitForDebuggerOnStart: false, flatten: true});
  } else {
    await until(async () => {
      try { await connect(`ws://127.0.0.1:${port}/session`); return true; }
      catch { return false; }
    }, 'Firefox remote agent');
    await send('session.new', {capabilities: {}});
    await send('session.subscribe', {events: ['log.entryAdded']});
    context = await until(async () => {
      const tree = await send('browsingContext.getTree', {});
      return tree.contexts.find(c => c.url === page)?.context;
    }, 'Firefox page');
  }
  async function evaluate(expression, userActivation = false) {
    const code = `(async () => JSON.stringify(await (${expression})))()`;
    if (browser === 'chromium') {
      const result = await send('Runtime.evaluate', {
        expression: code, returnByValue: true, awaitPromise: true, userGesture: userActivation,
      });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value === undefined ? undefined : JSON.parse(result.result.value);
    }
    const result = await send('script.evaluate', {
      expression: code, target: {context}, awaitPromise: true, userActivation, resultOwnership: 'none',
    });
    if (result.type === 'exception') throw new Error(result.exceptionDetails.text);
    return result.result.value === undefined ? undefined : JSON.parse(result.result.value);
  }
  if (action === 'fullscreen') {
    const ready = await until(() => evaluate(`(() => {
      if (globalThis.__playbackReport) return {outcome: globalThis.__playbackReport.outcome};
      return globalThis.__playbackFullscreenReady === true ? {ready:true} : false;
    })()`), 'fullscreen readiness');
    if (ready.ready) {
      await evaluate(`(async () => {
        await document.querySelector('#video').requestFullscreen();
        return Boolean(document.fullscreenElement);
      })()`, true);
      console.log(JSON.stringify({fullscreen: true}));
    } else console.log(JSON.stringify({fullscreen: false, outcome: ready.outcome}));
  } else if (action === 'app') {
    const sample = `(() => {
      const overlay = document.querySelector('#debug-overlay');
      return {
        button: document.querySelector('#play-dvd')?.dataset.state,
        disabled: document.querySelector('#play-dvd')?.disabled,
        text: document.querySelector('#playback-state')?.textContent,
        snapshot: JSON.parse(overlay?.dataset.snapshot ?? 'null'),
        nativeVisible: document.querySelector('#native-video')?.hidden === false,
        native: (() => {const v = document.querySelector('#native-video'); return v ? {
          currentTime:v.currentTime, paused:v.paused, ended:v.ended, readyState:v.readyState,
          error:v.error?.code ?? null, muted:v.muted,
          buffered:v.buffered.length ? [v.buffered.start(0),v.buffered.end(v.buffered.length-1)] : [],
        } : null;})(),
        fullscreen: Boolean(document.fullscreenElement),
        fullscreenElement: document.fullscreenElement?.id ?? null,
        fullscreenDisabled: document.querySelector('#fullscreen')?.disabled,
        mediaDiagnostics: document.querySelector('#log')?.textContent.split('\\n').filter(line => /(?:playback|metadata|media|decoder).*?(?:failed|unavailable)|BLURAY|BUNDLED|socket closed|invalid/.test(line)).slice(-12),
      };
    })()`;
    const samples = [];
    let activated = false, fullscreen = false, sampledAt = -Infinity, timedOut = false;
    let controls = null;
    let syncInstalled = false, sync = null;
    try { await until(async () => {
      let current;
      try { current = await evaluate(sample); } catch (error) {
        // CDP can list the newly navigated page before its first JS context.
        // This read has not executed; wait for that context instead of failing
        // an otherwise valid cold-start playback run.
        if (browser === 'chromium' && error.message === 'Cannot find default execution context') return false;
        throw error;
      }
      if (current.button === 'failed') {
        samples.push(current);
        await wait(100);
        console.log(JSON.stringify({outcome: 'error', error: current.text, consoleDiagnostics, samples, final: current}));
        return current;
      }
      if (current.button === 'paused' && !current.disabled && !activated) {
        await evaluate(`(document.querySelector('#play-dvd').click(), true)`, true);
        activated = true;
      }
      if (current.button === 'playing' && !activated) {
        // Activate/resume the audio context without toggling playback.
        await evaluate(`(document.dispatchEvent(new KeyboardEvent('keydown', {key:'F3', bubbles:true})), true)`, true);
        activated = true;
      }
      if (options.includes('--measure-sync') && current.button === 'playing' && !syncInstalled) {
        const probe = await readFile(new URL('./browser_debug_native_sync.js', import.meta.url), 'utf8');
        await evaluate(probe, true);
        syncInstalled = true;
      }
      if (options.includes('--fullscreen') && current.button === 'playing' &&
          current.fullscreenDisabled === false && !fullscreen) {
        await evaluate(`(document.querySelector('#fullscreen').click(), true)`, true);
        fullscreen = true;
      }
      if (options.includes('--fullscreen') && current.fullscreen &&
          current.snapshot?.presentation?.output === 'bundled-video' && current.fullscreenElement !== 'native-video') {
        throw Error('Bundled fullscreen did not use the video element');
      }
      if (samples.length === 0 || current.button !== samples.at(-1).button || performance.now() - sampledAt >= 1000) {
        if (options.includes('--controls') && controls === null && current.button === 'playing' &&
            current.native?.currentTime >= 1.5 && !current.disabled) {
          if (!current.nativeVisible) throw Error('Bundled control test requires native video output');
          controls = {};
          await evaluate(`(document.querySelector('#play-dvd').click(), true)`, true);
          const paused = await until(async () => {const s=await evaluate(sample); return s.button==='paused'&&!s.disabled?s:false;}, 'pause acknowledgement');
          await wait(350);
          const held = await evaluate(sample);
          controls.pauseTimeDelta = held.native.currentTime - paused.native.currentTime;
          if (!held.native.paused || Math.abs(controls.pauseTimeDelta) > 0.05) throw Error('Native A/V clock did not pause');
          await evaluate(`(document.querySelector('#play-dvd').click(), true)`, true);
          await until(async () => {const s=await evaluate(sample); return s.button==='playing'&&!s.disabled&&!s.native.paused?s:false;}, 'resume acknowledgement');
          await evaluate(`(()=>{const s=document.querySelector('#playback-scrubber');s.value='5000';s.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`, true);
          const sought = await until(async () => {const s=await evaluate(sample); return s.button==='playing'&&s.native.readyState>=2&&!s.native.paused&&s.native.currentTime>=4.9?s:false;}, 'native disc seek');
          controls.seekTime = sought.native.currentTime;
          if (controls.seekTime > 6.5) throw Error('Native A/V seek missed the requested position');
        }
        samples.push(current);
        sampledAt = performance.now();
      }
      if (current.button === 'passed' && current.snapshot?.states?.transport === 'closed') {
        if (syncInstalled) sync = await evaluate(`(()=>{const p=globalThis.__laserwebNativeSync;const s=p.snapshot();p.stop();return s;})()`);
        const counters = current.snapshot.counters;
        if (!counters.videoFramesRendered || counters.videoDecodeErrors || counters.audioDecodeErrors || counters.transportErrors) {
          throw new Error('Application ended without successful decoded and displayed media');
        }
        if (options.includes('--fullscreen') && !current.fullscreen) throw new Error('Application fullscreen was not entered');
        if (samples.at(-1) !== current) samples.push(current);
        return current;
      }
      return false;
    }, 'application playback EOF'); } catch (error) {
      console.log(JSON.stringify({outcome:'error', error:error.message, consoleDiagnostics, samples, final:samples.at(-1)}));
      timedOut = true;
    }
    if (!timedOut && samples.at(-1)?.button !== 'failed') console.log(JSON.stringify({outcome: 'success', controls, sync, samples, final: samples.at(-1)}));
  } else throw new Error('Unknown browser action');
} finally {
  if (browser === 'firefox' && socket?.readyState === WebSocket.OPEN) {
    try { await send('session.end'); } catch { /* runner owns browser cleanup */ }
  }
  for (const task of pending.values()) clearTimeout(task.timer);
  socket?.close();
}
