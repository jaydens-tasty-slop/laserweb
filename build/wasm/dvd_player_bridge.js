/* Synchronous Emscripten import used by the Worker-owned DVD player module. */

addToLibrary({
  $laserwebDVDPlayerBridgeRecordError: function(code) {
    Module["laserwebSectorBridgeLastError"] = code;
    var recorder = Module["laserwebSectorBridgeError"];
    if (typeof recorder === "function") {
      try {
        recorder(code);
      } catch (_) {
        // Diagnostic reporting must never unwind through libdvdread.
      }
    }
  },

  laserweb_sector_read_blocks__deps: ["$laserwebDVDPlayerBridgeRecordError"],
  laserweb_sector_read_blocks__sig: "iiii",
  laserweb_sector_read_blocks: function(destinationPointer, lba, blockCount) {
    var blockSize = 2048;
    var destinationStart = destinationPointer >>> 0;
    var byteCount = blockCount * blockSize;

    function currentDestination() {
      if (blockCount <= 0 || !Number.isSafeInteger(byteCount) ||
          byteCount > HEAPU8.byteLength ||
          destinationStart > HEAPU8.byteLength - byteCount) {
        return null;
      }
      return HEAPU8.subarray(destinationStart, destinationStart + byteCount);
    }

    function fail(code) {
      var destination = currentDestination();
      if (destination !== null) destination.fill(0);
      laserwebDVDPlayerBridgeRecordError(code);
      return -1;
    }

    if (!Number.isInteger(lba) || lba < 0 || !Number.isInteger(blockCount)) {
      return fail("invalid_range");
    }
    var destination = currentDestination();
    if (destination === null) return fail("invalid_range");
    destination.fill(0);

    var hook = Module["laserwebSectorReadBlocks"];
    if (typeof hook !== "function") return fail("missing_hook");

    var result;
    try {
      result = hook(lba, blockCount, destination);
    } catch (_) {
      return fail("hook_exception");
    }

    if (destination.buffer !== HEAPU8.buffer || destination.byteLength !== byteCount) {
      return fail("memory_changed");
    }
    if (!Number.isInteger(result)) {
      if ((typeof result === "object" && result !== null) ||
          typeof result === "function") {
        try {
          Promise.resolve(result).catch(function() {});
        } catch (_) {
          // A hostile thenable is still only an invalid return value.
        }
      }
      return fail("invalid_result");
    }
    if (result !== blockCount) return fail("invalid_result");

    Module["laserwebSectorBridgeLastError"] = null;
    return result;
  },
});
