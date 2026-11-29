import { parentPort, workerData } from "node:worker_threads";
import { attachMailbox } from "../web/scsi-mailbox.js";
import { ScsiDevice } from "../web/scsi-device.js";

const mailbox = attachMailbox(workerData.buffer, workerData.binding);
const device = new ScsiDevice({
  mailbox,
  port: workerData.port,
  ...workerData.binding,
  limits: workerData.limits,
  cancellationGeneration: workerData.cancellationGeneration,
  readGeneration: workerData.readGeneration,
  clientReadEpoch: BigInt(workerData.clientReadEpoch),
});

try {
  const command = {
    ...workerData.command,
    cdb: Uint8Array.from(workerData.command.cdb),
  };
  const executeOptions = {
    readEpoch: BigInt(workerData.readEpoch),
    ...(workerData.deadlineAfterMS === undefined
      ? {}
      : { deadlineMS: performance.now() + workerData.deadlineAfterMS }),
  };
  const completion = device.execute(command, executeOptions);
  parentPort.postMessage({ type: "result", completion }, [
    completion.sense.buffer,
    completion.data.buffer,
  ]);
} catch (error) {
  parentPort.postMessage({
    type: "error",
    name: error instanceof Error ? error.name : "Error",
    code: error?.code ?? "unknown",
    message: error instanceof Error ? error.message : "unknown ScsiDevice failure",
  });
} finally {
  workerData.port.close();
}
