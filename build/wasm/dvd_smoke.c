/*
 * LASERWEB-owned link and negative-runtime proof for libdvdnav's stream API.
 * This deliberately failing callback does not contain a DVD image and cannot
 * prove successful navigation.
 */
#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>

#include <dvdnav/dvdnav.h>
#include <dvdread/version.h>

#if defined(__EMSCRIPTEN__)
#include <emscripten/emscripten.h>
#define LASERWEB_EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define LASERWEB_EXPORT
#endif

enum {
  PROBE_OPEN_SUCCEEDED = 1,
  PROBE_HANDLE_RETURNED = 1 << 1,
  PROBE_CLOSE_SUCCEEDED = 1 << 2,
  PROBE_SEEK_CALLED = 1 << 3,
  PROBE_READ_CALLED = 1 << 4,
  PROBE_LOGGER_CALLED = 1 << 5,
  PROBE_EXPECTED_FAILURE = PROBE_SEEK_CALLED | PROBE_LOGGER_CALLED,
};

typedef struct {
  uint32_t seek_calls;
  uint32_t read_calls;
  uint32_t log_calls;
  uint64_t last_offset;
  uint32_t last_read_size;
} laserweb_stream_probe;

static int probe_seek(void *opaque, uint64_t offset) {
  laserweb_stream_probe *probe = opaque;
  probe->seek_calls++;
  probe->last_offset = offset;
  return -1;
}

static int probe_read(void *opaque, void *buffer, int size) {
  laserweb_stream_probe *probe = opaque;
  (void)buffer;
  probe->read_calls++;
  probe->last_read_size = size > 0 ? (uint32_t)size : 0;
  return -1;
}

static void probe_log(void *opaque, dvdnav_logger_level_t level,
                      const char *format, va_list arguments) {
  laserweb_stream_probe *probe = opaque;
  (void)level;
  (void)format;
  (void)arguments;
  probe->log_calls++;
}

LASERWEB_EXPORT
uint32_t laserweb_dvdread_version_code(void) {
  return DVDREAD_VERSION;
}

LASERWEB_EXPORT
uint32_t laserweb_dvdnav_version_code(void) {
  const char *linked_version = dvdnav_version();
  return linked_version != 0 && linked_version[0] != '\0' ? DVDNAV_VERSION : 0;
}

/*
 * Exercise the exact libdvdnav adapter seam without a disc or filesystem.
 * The returned bits let a caller observe which paths the deliberately
 * failing closure reached:
 *   bit 0 open succeeded, bit 1 a handle was returned, bit 2 close succeeded,
 *   bit 3 seek called, bit 4 read called, bit 5 logger called.
 */
LASERWEB_EXPORT
uint32_t laserweb_dvdnav_stream_probe(void) {
  laserweb_stream_probe probe = {0};
  dvdnav_stream_cb stream = {
    .pf_seek = probe_seek,
    .pf_read = probe_read,
    .pf_readv = NULL,
  };
  const dvdnav_logger_cb logger = {.pf_log = probe_log};
  dvdnav_t *dvdnav = NULL;
  dvdnav_status_t status =
      dvdnav_open_stream2(&dvdnav, &probe, &logger, &stream);
  uint32_t result =
      status == DVDNAV_STATUS_OK ? PROBE_OPEN_SUCCEEDED : 0u;

  if (dvdnav != NULL) {
    result |= PROBE_HANDLE_RETURNED;
    if (dvdnav_close(dvdnav) == DVDNAV_STATUS_OK)
      result |= PROBE_CLOSE_SUCCEEDED;
  }
  if (probe.seek_calls != 0)
    result |= PROBE_SEEK_CALLED;
  if (probe.read_calls != 0)
    result |= PROBE_READ_CALLED;
  if (probe.log_calls != 0)
    result |= PROBE_LOGGER_CALLED;

  return result;
}

#if defined(LASERWEB_NATIVE_SMOKE_MAIN)
int main(void) {
  return laserweb_dvdread_version_code() == 70101 &&
                 laserweb_dvdnav_version_code() == 70001 &&
                 laserweb_dvdnav_stream_probe() == PROBE_EXPECTED_FAILURE
             ? 0
             : 1;
}
#endif
