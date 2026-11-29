// Embedded only by Go builds with the laserweb_debug tag.
export function createBrowserDebug({
  window: host = globalThis,
  document: doc = host.document,
  fetch: fetcher = host.fetch.bind(host),
  WebSocket: Socket = host.WebSocket,
  evaluate = source => (0, eval)(source),
  now = () => host.performance.now(),
} = {}) {
  const maxPending = 8, maxResultBytes = 256 * 1024;
  const pageID = host.crypto.randomUUID(); // A new ID per tab, including duplicated tabs.
  const button = doc.createElement("button");
  button.type = "button";
  button.id = "browser-debug-status";
  doc.body.append(button);
  const pending = new Map(), errors = [];
  let socket = null, reconnectTimer = null, helloTimer = null, sessionAbort = null, stopped = false;
  let retryMS = 1000, generation = 0;
  const api = {pageID, clientID: null, status: "connecting", errors, stop};

  function update(status = api.status) {
    api.status = status;
    const armed = [...pending.values()].filter(task => task.gesture).length;
    button.textContent = armed ? `Debug: tap to run (${armed})` :
      `Debug: ${status}${api.clientID ? ` · ${api.clientID.slice(0, 8)}` : ""}`;
    button.title = api.clientID ?? "Browser debug connection";
    button.dataset.state = armed ? "armed" : status;
  }

  function remember(error) {
    errors.push({at: now(), message: String(error).slice(0, 2048)});
    if (errors.length > 32) errors.shift();
  }

  function send(message) {
    if (socket?.readyState === Socket.OPEN) socket.send(JSON.stringify(message));
  }

  function status() {
    send({type: "status", visible: !doc.hidden, title: doc.title.slice(0, 128)});
  }

  function finish(id, fields) {
    const task = pending.get(id);
    if (!task) return; // A timed out or disconnected command cannot report into a new connection.
    pending.delete(id);
    host.clearTimeout(task.timer);
    let encoded;
    try {
      encoded = JSON.stringify({type: "result", id, elapsed_ms: now() - task.started, ...fields});
      if (new TextEncoder().encode(encoded).length > maxResultBytes) throw Error("Result exceeds 256 KiB");
    } catch (error) {
      encoded = JSON.stringify({type: "result", id, ok: false, error: String(error).slice(0, 2048)});
    }
    if (socket?.readyState === Socket.OPEN) socket.send(encoded);
    update();
  }

  function execute(id) {
    const task = pending.get(id);
    if (!task || task.running) return;
    // This check also covers a gesture timer delayed by Safari fullscreen/background throttling.
    if (now() - task.started >= task.timeoutMS) {
      finish(id, {ok: false, error: "Command timed out"}); return;
    }
    task.gesture = false;
    task.running = true;
    try {
      // Run synchronously inside a real button click when gesture was requested.
      const value = evaluate(task.source);
      Promise.resolve(value).then(value => {
        const valueType = typeof value;
        finish(id, {ok: true, value: value === undefined ? null : value,
          value_type: valueType});
      }, error => finish(id, {ok: false, error: String(error).slice(0, 2048)}));
    } catch (error) {
      finish(id, {ok: false, error: String(error).slice(0, 2048)});
    }
    update();
  }

  function command(message) {
    if (message.type === "cancel") {
      const task = pending.get(message.id);
      if (task) {host.clearTimeout(task.timer); pending.delete(message.id); update();}
      return;
    }
    if (message.type !== "eval" || typeof message.id !== "string" ||
      typeof message.source !== "string" || new TextEncoder().encode(message.source).length > 64 * 1024 ||
      !Number.isInteger(message.timeout_ms) || message.timeout_ms < 100 || message.timeout_ms > 60000 ||
      pending.has(message.id)) return;
    if (pending.size >= maxPending) {
      send({type: "result", id: message.id, ok: false, error: "Browser debug queue is full"}); return;
    }
    const task = {source: message.source, timeoutMS: message.timeout_ms,
      gesture: message.gesture === true, running: false, started: now(), timer: null};
    task.timer = host.setTimeout(() => finish(message.id, {ok: false, error: "Command timed out"}), task.timeoutMS);
    pending.set(message.id, task);
    if (!task.gesture) execute(message.id);
    else update();
  }

  function clearPending() {
    for (const task of pending.values()) host.clearTimeout(task.timer);
    pending.clear();
  }

  function retry(connectionGeneration, error) {
    if (stopped || connectionGeneration !== generation) return;
    if (error) remember(error);
    host.clearTimeout(helloTimer);
    helloTimer = null;
    clearPending();
    api.clientID = null;
    update("disconnected");
    if (reconnectTimer !== null) return;
    reconnectTimer = host.setTimeout(() => {reconnectTimer = null; connect();}, retryMS);
    retryMS = Math.min(10000, retryMS * 2);
  }

  async function connect() {
    if (stopped) return;
    const connectionGeneration = ++generation;
    update("connecting");
    try {
      const abort = new (host.AbortController ?? globalThis.AbortController)();
      sessionAbort = abort;
      const fetchTimer = host.setTimeout(() => abort.abort(), 8000);
      let session;
      try {
        const response = await fetcher("/api/v1/session", {credentials: "same-origin", cache: "no-store", signal: abort.signal});
        if (!response.ok) throw Error(response.status === 401 ? "Waiting for LASERWEB pairing" : "Session unavailable");
        session = await response.json();
      } finally {host.clearTimeout(fetchTimer); if (sessionAbort === abort) sessionAbort = null;}
      if (typeof session.csrf_token !== "string" || !session.csrf_token) throw Error("Session unavailable");
      if (stopped || connectionGeneration !== generation) return;
      const url = new URL("/ws/debug/browser", host.location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const connection = new Socket(url.href, "laserweb.browser-debug.v1");
      socket = connection;
      helloTimer = host.setTimeout(() => connection.close(), 8000);
      connection.addEventListener("open", () => {
        if (socket !== connection || stopped) return;
        connection.send(JSON.stringify({type: "hello", csrf: session.csrf_token, page_id: pageID,
          url: host.location.href, title: doc.title.slice(0, 128), visible: !doc.hidden}));
      });
      connection.addEventListener("message", event => {
        if (socket !== connection || stopped) return;
        try {
          const message = JSON.parse(event.data);
          if (message.type === "ready" && typeof message.client_id === "string") {
            host.clearTimeout(helloTimer); helloTimer = null;
            api.clientID = message.client_id; retryMS = 1000; update("connected"); status();
          } else if (api.clientID !== null) command(message);
        } catch (error) {remember(error);}
      });
      connection.addEventListener("close", () => {
        if (socket === connection) {socket = null; retry(connectionGeneration);}
      });
      connection.addEventListener("error", () => connection.close());
    } catch (error) { retry(connectionGeneration, error); }
  }

  function click() {
    // Only a trusted click supplies transient user activation; never simulate it.
    for (const [id, task] of pending) if (task.gesture) execute(id);
    if (!socket && !stopped) {
      host.clearTimeout(reconnectTimer); reconnectTimer = null; connect();
    }
  }
  function pageError(event) {remember(event.message ?? event.reason ?? "Page error");}
  function stop() {
    if (stopped) return;
    stopped = true; generation++;
    sessionAbort?.abort(); sessionAbort = null;
    host.clearTimeout(reconnectTimer); host.clearTimeout(helloTimer); host.clearInterval(heartbeat);
    clearPending();
    socket?.close(); socket = null; api.clientID = null;
    doc.removeEventListener("visibilitychange", status);
    host.removeEventListener("error", pageError); host.removeEventListener("unhandledrejection", pageError);
    host.removeEventListener("pagehide", pageHide); host.removeEventListener("pageshow", pageShow);
    button.removeEventListener("click", click); button.remove(); update("stopped");
  }
  function pageHide(event) {if (!event.persisted) stop(); else socket?.close();}
  function pageShow() {if (!stopped && !socket && reconnectTimer === null) connect();}

  button.addEventListener("click", click);
  doc.addEventListener("visibilitychange", status);
  host.addEventListener("error", pageError); host.addEventListener("unhandledrejection", pageError);
  host.addEventListener("pagehide", pageHide); host.addEventListener("pageshow", pageShow);
  const heartbeat = host.setInterval(status, 20000);
  connect();
  return api;
}

// Importing the module in a normal page never enables a debug connection.
if (typeof window !== "undefined" && new URL(window.location.href).searchParams.get("debug") === "1") {
  window.laserwebDebug = createBrowserDebug();
}
