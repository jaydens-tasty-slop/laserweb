import { parentPort } from "node:worker_threads";
const scope = new EventTarget();
scope.postMessage = (message, transfer = []) => parentPort.postMessage(message, transfer);
scope.close = () => parentPort.close();
scope.crossOriginIsolated = true;
globalThis.self = scope;
await import("../web/read-worker.js");
parentPort.on("message", data => scope.dispatchEvent(new MessageEvent("message", { data })));
