/* Generated-equivalent header for bundled libudfread 1.2.0. */
#ifndef UDFREAD_VERSION_H_
#define UDFREAD_VERSION_H_

#ifdef UDFREAD_API_EXPORT
#include "attributes.h"
#elif !defined(UDF_PUBLIC)
#define UDF_PUBLIC
#endif

#define UDFREAD_VERSION_CODE(major, minor, micro) \
    (((major) * 10000) +                         \
     ((minor) *   100) +                         \
     ((micro) *     1))

#define UDFREAD_VERSION_MAJOR 1
#define UDFREAD_VERSION_MINOR 2
#define UDFREAD_VERSION_MICRO 0
#define UDFREAD_VERSION_STRING "1.2.0"
#define UDFREAD_VERSION \
    UDFREAD_VERSION_CODE(UDFREAD_VERSION_MAJOR, UDFREAD_VERSION_MINOR, UDFREAD_VERSION_MICRO)

UDF_PUBLIC void udfread_get_version(int *major, int *minor, int *micro);

#endif
