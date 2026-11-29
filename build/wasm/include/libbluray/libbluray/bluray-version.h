/* Generated-equivalent header for the pinned libbluray 1.5.0 source. */
#ifndef BLURAY_VERSION_H_
#define BLURAY_VERSION_H_

#define BLURAY_VERSION_CODE(major, minor, micro) \
    (((major) * 10000) +                         \
     ((minor) *   100) +                         \
     ((micro) *     1))

#define BLURAY_VERSION_MAJOR 1
#define BLURAY_VERSION_MINOR 5
#define BLURAY_VERSION_MICRO 0
#define BLURAY_VERSION_STRING "1.5.0"
#define BLURAY_VERSION \
    BLURAY_VERSION_CODE(BLURAY_VERSION_MAJOR, BLURAY_VERSION_MINOR, BLURAY_VERSION_MICRO)

#endif
