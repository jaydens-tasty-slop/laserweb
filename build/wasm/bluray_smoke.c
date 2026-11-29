/*
 * Compile/link and runtime proofs for libbluray's block callback API.
 */

#include "libbluray/bluray.h"
#include "libbluray/bluray-version.h"
#include "libbluray/disc/laserweb_sector_bridge.h"
#include "libbluray/disc/properties.h"
#include "file/filesystem.h"

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if defined(__EMSCRIPTEN__)
#include <emscripten/emscripten.h>
#define LASERWEB_EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define LASERWEB_EXPORT
#endif

enum {
    PROBE_INITIALIZED = 1,
    PROBE_CALLBACK_CALLED = 2,
    PROBE_OPEN_REJECTED = 4,
    PROBE_CALLBACK_SHAPE_VALID = 8,
};

enum {
    POSITIVE_PROBE_INITIALIZED = 1,
    POSITIVE_PROBE_OPENED = 2,
    POSITIVE_PROBE_DISC_INFO = 4,
    POSITIVE_PROBE_BLURAY_DETECTED = 8,
    POSITIVE_PROBE_VOLUME_VALID = 16,
    POSITIVE_PROBE_LAYOUT_VALID = 32,
    POSITIVE_PROBE_CLEAR_ONLY = 64,
};

enum {
    DISC_PROBE_INITIALIZED = 1,
    DISC_PROBE_OPENED = 2,
    DISC_PROBE_INFO = 4,
    DISC_PROBE_BLURAY = 8,
    DISC_PROBE_AACS = 16,
    DISC_PROBE_BDPLUS = 32,
    DISC_PROBE_BDJ = 64,
    DISC_PROBE_CLEAR = 128,
    DISC_PROBE_TITLES = 256,
};

enum {
    BRIDGE_PROBE_INITIALIZED = 1,
    BRIDGE_PROBE_READ_SUCCEEDED = 2,
    BRIDGE_PROBE_PATTERN_VALID = 4,
    BRIDGE_PROBE_FAILURE_ZEROED = 8,
};

enum {
    BRIDGE_PROBE_LBA = 0x12345,
};

enum {
    MARKER_PROBE_AACS = 1,
    MARKER_PROBE_BDPLUS = 2,
    MARKER_PROBE_HANDLER_LEAK = 4,
};

enum {
    PROPERTY_PROBE_GET_UNAVAILABLE = 1,
    PROPERTY_PROBE_PUT_UNAVAILABLE = 2,
};

struct probe_context {
    unsigned calls;
    int valid_shape;
};

static int reject_blocks(void *opaque, void *buffer, int lba, int num_blocks)
{
    struct probe_context *context = (struct probe_context *)opaque;

    if (!context) {
        return -1;
    }
    context->calls++;
    context->valid_shape = buffer != NULL && lba >= 0 && num_blocks > 0;
    return -1;
}

static uint8_t bridge_probe_byte(size_t index)
{
    return (uint8_t)((index * 17U + 31U) & 0xffU);
}

static int bridge_probe_pattern_valid(const uint8_t *buffer)
{
    size_t index;

    for (index = 0; index < LASERWEB_BLURAY_BLOCK_SIZE; index++) {
        if (buffer[index] != bridge_probe_byte(index)) {
            return 0;
        }
    }
    return 1;
}

static int bridge_probe_zeroed(const uint8_t *buffer)
{
    size_t index;

    for (index = 0; index < LASERWEB_BLURAY_BLOCK_SIZE; index++) {
        if (buffer[index] != 0) {
            return 0;
        }
    }
    return 1;
}

static unsigned marker_probe_mode;
static int disc_probe_title_count = -1;
static int disc_probe_main_title = -1;

static void marker_probe_close(BD_FILE_H *file)
{
    (void)file;
}

static BD_FILE_H marker_probe_file = {
    .internal = NULL,
    .close = marker_probe_close,
    .seek = NULL,
    .tell = NULL,
    .eof = NULL,
    .read = NULL,
    .write = NULL,
};

static BD_DIR_H *marker_probe_open_dir(void *handle, const char *path)
{
    (void)handle;
    (void)path;
    return NULL;
}

static BD_FILE_H *marker_probe_open_file(void *handle, const char *path)
{
    (void)handle;
    if ((marker_probe_mode & MARKER_PROBE_AACS) != 0 &&
        strcmp(path, "AACS/Unit_Key_RO.inf") == 0) {
        return &marker_probe_file;
    }
    if ((marker_probe_mode & MARKER_PROBE_BDPLUS) != 0 &&
        strcmp(path, "BDSVM/00000.svm") == 0) {
        return &marker_probe_file;
    }
    return NULL;
}

static void bridge_probe_wipe(uint8_t *buffer)
{
    volatile uint8_t *cursor = buffer;
    size_t remaining = LASERWEB_BLURAY_BLOCK_SIZE;

    while (remaining-- > 0) {
        *cursor++ = 0;
    }
}

LASERWEB_EXPORT int laserweb_bluray_version_code(void)
{
    int major = 0;
    int minor = 0;
    int micro = 0;

    bd_get_version(&major, &minor, &micro);
    return BLURAY_VERSION_CODE(major, minor, micro);
}

LASERWEB_EXPORT int laserweb_bluray_stream_probe(void)
{
    struct probe_context context = {0};
    BLURAY *bluray = bd_init();
    int flags = 0;

    if (!bluray) {
        return flags;
    }
    flags |= PROBE_INITIALIZED;

    if (!bd_open_stream(bluray, &context, reject_blocks)) {
        flags |= PROBE_OPEN_REJECTED;
    }
    if (context.calls > 0) {
        flags |= PROBE_CALLBACK_CALLED;
    }
    if (context.valid_shape) {
        flags |= PROBE_CALLBACK_SHAPE_VALID;
    }

    bd_close(bluray);
    return flags;
}

LASERWEB_EXPORT int laserweb_bluray_sector_bridge_probe(void)
{
    uint8_t destination[LASERWEB_BLURAY_BLOCK_SIZE];
    BLURAY *bluray = bd_init();
    int flags = 0;
    int result;

    if (!bluray) {
        return flags;
    }
    flags |= BRIDGE_PROBE_INITIALIZED;

    memset(destination, 0xa5, sizeof(destination));
    result = laserweb_bluray_read_blocks(NULL, destination, BRIDGE_PROBE_LBA, 1);
    if (result == 1) {
        flags |= BRIDGE_PROBE_READ_SUCCEEDED;
        if (bridge_probe_pattern_valid(destination)) {
            flags |= BRIDGE_PROBE_PATTERN_VALID;
        }
    } else if (bridge_probe_zeroed(destination)) {
        flags |= BRIDGE_PROBE_FAILURE_ZEROED;
    }

    bridge_probe_wipe(destination);
    bd_close(bluray);
    return flags;
}

/*
 * Exercise the clear-only libbluray patch with caller-provided fake marker
 * files. The result exposes detection bits plus a fail-closed sentinel if any
 * decryptor/backend ever reports itself available or handles the media.
 */
LASERWEB_EXPORT int laserweb_bluray_protection_marker_probe(int marker_mode)
{
    const BLURAY_DISC_INFO *info;
    BLURAY *bluray;
    int flags = 0;

    if (marker_mode < 0 || (marker_mode & ~(MARKER_PROBE_AACS | MARKER_PROBE_BDPLUS)) != 0) {
        return -1;
    }
    marker_probe_mode = (unsigned)marker_mode;
    bluray = bd_init();
    if (!bluray) {
        marker_probe_mode = 0;
        return -1;
    }
    (void)bd_open_files(bluray, NULL, marker_probe_open_dir, marker_probe_open_file);
    info = bd_get_disc_info(bluray);
    if (info) {
        if (info->aacs_detected) {
            flags |= MARKER_PROBE_AACS;
        }
        if (info->bdplus_detected) {
            flags |= MARKER_PROBE_BDPLUS;
        }
        if (info->libaacs_detected || info->aacs_handled ||
            info->libbdplus_detected || info->bdplus_handled) {
            flags |= MARKER_PROBE_HANDLER_LEAK;
        }
    }
    bd_close(bluray);
    marker_probe_mode = 0;
    return flags;
}

/*
 * A title-bearing disc makes nav_get_title_list() consult libbluray's
 * persistent playlist properties. The clear-only browser build must treat
 * that optional history as unavailable without touching a host filesystem.
 */
LASERWEB_EXPORT int laserweb_bluray_property_storage_probe(void)
{
    const char *path = "/laserweb-property-probe-must-not-be-opened";
    char *value;
    int flags = 0;

    value = bdpriv_properties_get(path, "main_feature");
    if (!value) {
        flags |= PROPERTY_PROBE_GET_UNAVAILABLE;
    }
    if (bdpriv_properties_put(path, "main_feature", "00000.mpls") < 0) {
        flags |= PROPERTY_PROBE_PUT_UNAVAILABLE;
    }
    free(value);
    return flags;
}

LASERWEB_EXPORT int laserweb_bluray_positive_stream_probe(void)
{
    const BLURAY_DISC_INFO *info;
    BLURAY *bluray = bd_init();
    int flags = 0;

    if (!bluray) {
        return flags;
    }
    flags |= POSITIVE_PROBE_INITIALIZED;

    if (!bd_open_stream(bluray, NULL, laserweb_bluray_read_blocks)) {
        bd_close(bluray);
        return flags;
    }
    flags |= POSITIVE_PROBE_OPENED;

    info = bd_get_disc_info(bluray);
    if (info) {
        flags |= POSITIVE_PROBE_DISC_INFO;
        if (info->bluray_detected) {
            flags |= POSITIVE_PROBE_BLURAY_DETECTED;
        }
        if (info->udf_volume_id &&
            strcmp(info->udf_volume_id, "LASERWEB_BD_TEST") == 0) {
            flags |= POSITIVE_PROBE_VOLUME_VALID;
        }
        if (info->first_play_supported && !info->top_menu_supported &&
            info->num_titles == 0) {
            flags |= POSITIVE_PROBE_LAYOUT_VALID;
        }
        if (!info->aacs_detected && !info->bdplus_detected &&
            !info->bdj_detected) {
            flags |= POSITIVE_PROBE_CLEAR_ONLY;
        }
    }

    bd_close(bluray);
    return flags;
}

/*
 * Production-shaped, read-only classification and title-catalog probe. It
 * intentionally stops before title enumeration when an AACS/BD+ marker or
 * any BD-J indication is present. The caller sees bounded flags and counts,
 * never disc IDs, filesystem paths, or metadata strings.
 */
LASERWEB_EXPORT int laserweb_bluray_disc_probe(void)
{
    const BLURAY_DISC_INFO *info;
    BLURAY *bluray = bd_init();
    uint32_t title_count;
    int flags = 0;

    disc_probe_title_count = -1;
    disc_probe_main_title = -1;
    if (!bluray) {
        return flags;
    }
    flags |= DISC_PROBE_INITIALIZED;
    if (!bd_open_stream(bluray, NULL, laserweb_bluray_read_blocks)) {
        bd_close(bluray);
        return flags;
    }
    flags |= DISC_PROBE_OPENED;
    info = bd_get_disc_info(bluray);
    if (!info) {
        bd_close(bluray);
        return flags;
    }
    flags |= DISC_PROBE_INFO;
    if (info->bluray_detected) flags |= DISC_PROBE_BLURAY;
    if (info->aacs_detected) flags |= DISC_PROBE_AACS;
    if (info->bdplus_detected) flags |= DISC_PROBE_BDPLUS;
    if (info->bdj_detected) flags |= DISC_PROBE_BDJ;
    if (info->bluray_detected && !info->aacs_detected &&
        !info->bdplus_detected && !info->bdj_detected) {
        flags |= DISC_PROBE_CLEAR;
        title_count = bd_get_titles(bluray, TITLES_RELEVANT, 0);
        /*
         * bd_get_titles() returns zero both for an empty result and when
         * nav_get_title_list() fails.  Neither case is a usable catalog, so
         * only advertise DISC_PROBE_TITLES when at least one bounded title
         * was actually returned.
         */
        if (title_count > 0 && title_count <= INT32_MAX) {
            disc_probe_title_count = (int)title_count;
            disc_probe_main_title = bd_get_main_title(bluray);
            flags |= DISC_PROBE_TITLES;
        }
    }
    bd_close(bluray);
    return flags;
}

LASERWEB_EXPORT int laserweb_bluray_disc_probe_title_count(void)
{
    return disc_probe_title_count;
}

LASERWEB_EXPORT int laserweb_bluray_disc_probe_main_title(void)
{
    return disc_probe_main_title;
}

#if defined(LASERWEB_NATIVE_SMOKE_MAIN)
enum {
    NATIVE_BRIDGE_SUCCESS = 1,
    NATIVE_BRIDGE_PARTIAL = 2,
};

static int native_bridge_mode;

int laserweb_sector_read_blocks(void *destination, int lba, int block_count)
{
    uint8_t *bytes = (uint8_t *)destination;
    size_t index;

    if (!destination || lba != BRIDGE_PROBE_LBA || block_count != 1) {
        return -1;
    }
    if (native_bridge_mode == NATIVE_BRIDGE_PARTIAL) {
        memset(bytes, 0x7b, LASERWEB_BLURAY_BLOCK_SIZE / 2);
        return 0;
    }
    if (native_bridge_mode != NATIVE_BRIDGE_SUCCESS) {
        return -1;
    }
    for (index = 0; index < LASERWEB_BLURAY_BLOCK_SIZE; index++) {
        bytes[index] = bridge_probe_byte(index);
    }
    return block_count;
}

int main(void)
{
    if (laserweb_bluray_version_code() != 10500 ||
        laserweb_bluray_stream_probe() != 15 ||
        laserweb_bluray_protection_marker_probe(0) != 0 ||
        laserweb_bluray_protection_marker_probe(MARKER_PROBE_AACS) != MARKER_PROBE_AACS ||
        laserweb_bluray_protection_marker_probe(MARKER_PROBE_BDPLUS) != 0 ||
        laserweb_bluray_protection_marker_probe(
            MARKER_PROBE_AACS | MARKER_PROBE_BDPLUS) !=
            (MARKER_PROBE_AACS | MARKER_PROBE_BDPLUS) ||
        laserweb_bluray_protection_marker_probe(-1) != -1 ||
        laserweb_bluray_property_storage_probe() != 3) {
        return 1;
    }
    native_bridge_mode = NATIVE_BRIDGE_SUCCESS;
    if (laserweb_bluray_sector_bridge_probe() != 7) {
        return 1;
    }
    native_bridge_mode = NATIVE_BRIDGE_PARTIAL;
    return laserweb_bluray_sector_bridge_probe() == 9 ? 0 : 1;
}
#endif
