import { parentPort, workerData } from "node:worker_threads";

import { attachMailbox } from "../../internal/server/web/scsi-mailbox.js";
import { SectorDevice } from "../../internal/server/web/sector-device.js";
import { createSectorReadBlocksHook } from "../../internal/server/web/wasm-sector-bridge.js";

const mailbox = attachMailbox(workerData.buffer, workerData.binding);
const device = new SectorDevice({
  mailbox,
  port: workerData.port,
  ...workerData.binding,
  capacity: workerData.capacity,
  limits: workerData.limits,
  readTimeoutMS: workerData.readTimeoutMS,
  clientReadEpoch: 1n,
});

try {
  const { default: createModule } = await import(workerData.moduleURL);
  const bridgeErrors = [];
  const module = await createModule({
    laserwebSectorReadBlocks: createSectorReadBlocksHook({ device, readEpoch: 1n }),
    laserwebSectorBridgeError(code) {
      bridgeErrors.push(code);
    },
  });
  parentPort.postMessage({
    type: "result",
    flags: module._laserweb_bluray_positive_stream_probe(),
    bridgeErrors,
    lastError: module.laserwebSectorBridgeLastError ?? null,
  });
} catch (error) {
  parentPort.postMessage({
    type: "error",
    message: error instanceof Error ? error.message : "unknown Blu-ray bridge failure",
  });
} finally {
  workerData.port.close();
}
