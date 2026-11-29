#ifndef LASERWEB_BLURAY_BDMV_MODE_H
#define LASERWEB_BLURAY_BDMV_MODE_H

#include <stdint.h>

#include <libbluray/bluray.h>

#include "bluray_h264_sps.h"

/* Conventional 2D BD-ROM primary-video modes supported by this AVC path. */
static int laserweb_bdmv_is_interlaced(int format) {
  return format == BLURAY_VIDEO_FORMAT_480I ||
         format == BLURAY_VIDEO_FORMAT_576I ||
         format == BLURAY_VIDEO_FORMAT_1080I;
}

static int laserweb_bdmv_descriptor_is_conventional(int format, int rate,
                                                     int aspect) {
  int standard_definition = format == BLURAY_VIDEO_FORMAT_480I ||
                            format == BLURAY_VIDEO_FORMAT_576I;

  if (standard_definition) {
    if (aspect != BLURAY_ASPECT_RATIO_4_3 &&
        aspect != BLURAY_ASPECT_RATIO_16_9) {
      return 0;
    }
  } else if (aspect != BLURAY_ASPECT_RATIO_16_9) {
    return 0;
  }
  switch (format) {
    case BLURAY_VIDEO_FORMAT_480I:
      return rate == BLURAY_VIDEO_RATE_30000_1001;
    case BLURAY_VIDEO_FORMAT_576I:
      return rate == BLURAY_VIDEO_RATE_25;
    case BLURAY_VIDEO_FORMAT_1080I:
      return rate == BLURAY_VIDEO_RATE_25 ||
             rate == BLURAY_VIDEO_RATE_30000_1001;
    case BLURAY_VIDEO_FORMAT_720P:
      return rate == BLURAY_VIDEO_RATE_24000_1001 ||
             rate == BLURAY_VIDEO_RATE_24 || rate == BLURAY_VIDEO_RATE_50 ||
             rate == BLURAY_VIDEO_RATE_60000_1001;
    case BLURAY_VIDEO_FORMAT_1080P:
      return rate == BLURAY_VIDEO_RATE_24000_1001 ||
             rate == BLURAY_VIDEO_RATE_24;
    default:
      return 0;
  }
}

static int laserweb_bdmv_descriptor_is_ultra_hd(int format, int rate,
                                                int aspect) {
  if ((format != BLURAY_VIDEO_FORMAT_1080P &&
       format != BLURAY_VIDEO_FORMAT_2160P) ||
      aspect != BLURAY_ASPECT_RATIO_16_9) {
    return 0;
  }
  return rate == BLURAY_VIDEO_RATE_24000_1001 ||
         rate == BLURAY_VIDEO_RATE_24 || rate == BLURAY_VIDEO_RATE_25 ||
         rate == BLURAY_VIDEO_RATE_50 ||
         rate == BLURAY_VIDEO_RATE_60000_1001;
}

static int laserweb_bdmv_descriptor_is_supported(int codec, int format,
                                                 int rate, int aspect) {
  if (codec == BLURAY_STREAM_TYPE_VIDEO_MPEG1 ||
      codec == BLURAY_STREAM_TYPE_VIDEO_MPEG2 ||
      codec == BLURAY_STREAM_TYPE_VIDEO_H264 ||
      codec == BLURAY_STREAM_TYPE_VIDEO_VC1) {
    return laserweb_bdmv_descriptor_is_conventional(format, rate, aspect);
  }
  if (codec == BLURAY_STREAM_TYPE_VIDEO_HEVC) {
    return laserweb_bdmv_descriptor_is_ultra_hd(format, rate, aspect);
  }
  return 0;
}

static int laserweb_bdmv_dimensions_match(int codec, int format, int width,
                                          int height) {
  switch (format) {
    case BLURAY_VIDEO_FORMAT_480I:
      return width == 720 && height == 480;
    case BLURAY_VIDEO_FORMAT_576I:
      return width == 720 && height == 576;
    case BLURAY_VIDEO_FORMAT_1080I:
    case BLURAY_VIDEO_FORMAT_1080P:
      return (width == 1920 ||
              (codec != BLURAY_STREAM_TYPE_VIDEO_HEVC && width == 1440)) &&
             height == 1080;
    case BLURAY_VIDEO_FORMAT_720P:
      return width == 1280 && height == 720;
    case BLURAY_VIDEO_FORMAT_2160P:
      return width == 3840 && height == 2160;
    default:
      return 0;
  }
}

static int laserweb_bdmv_scan_matches(int format, int scan_mode) {
  if (laserweb_bdmv_is_interlaced(format)) {
    return scan_mode == LASERWEB_H264_SCAN_FIELD_OR_FRAME ||
           scan_mode == LASERWEB_H264_SCAN_FIELD_OR_MBAFF;
  }
  return scan_mode == LASERWEB_H264_SCAN_FRAME_ONLY;
}

static int laserweb_rational_equals(int left_num, int left_den,
                                    int right_num, int right_den) {
  if (left_num <= 0 || left_den <= 0 || right_num <= 0 || right_den <= 0) {
    return 0;
  }
  return (int64_t)left_num * (int64_t)right_den ==
         (int64_t)right_num * (int64_t)left_den;
}

/*
 * libbluray reports complete-frame cadence even though BDA mode tables name
 * interlaced modes by field cadence (for example, 59.94i is rate code 4,
 * 30000/1001 frames/s). FFmpeg may report either complete-frame or field
 * cadence depending on whether AVC uses paired frame pictures or field
 * pictures.
 */
static int laserweb_bdmv_rate_matches(int codec, int format, int rate,
                                      int numerator, int denominator) {
  int interlaced = laserweb_bdmv_is_interlaced(format);
  int frame_num;
  int frame_den;
  int field_num;
  int field_den;

  switch (rate) {
    case BLURAY_VIDEO_RATE_24000_1001:
      frame_num = field_num = 24000;
      frame_den = field_den = 1001;
      break;
    case BLURAY_VIDEO_RATE_24:
      frame_num = field_num = 24;
      frame_den = field_den = 1;
      break;
    case BLURAY_VIDEO_RATE_25:
      frame_num = 25;
      field_num = interlaced ? 50 : 25;
      frame_den = field_den = 1;
      break;
    case BLURAY_VIDEO_RATE_30000_1001:
      frame_num = 30000;
      field_num = interlaced ? 60000 : 30000;
      frame_den = field_den = 1001;
      break;
    case BLURAY_VIDEO_RATE_50:
      frame_num = field_num = 50;
      frame_den = field_den = 1;
      break;
    case BLURAY_VIDEO_RATE_60000_1001:
      if (codec == BLURAY_STREAM_TYPE_VIDEO_HEVC &&
          (format == BLURAY_VIDEO_FORMAT_1080P ||
           format == BLURAY_VIDEO_FORMAT_2160P) &&
          laserweb_rational_equals(numerator, denominator, 60, 1)) {
        return 1;
      }
      frame_num = field_num = 60000;
      frame_den = field_den = 1001;
      break;
    default:
      return 0;
  }
  return laserweb_rational_equals(numerator, denominator, frame_num,
                                  frame_den) ||
         (interlaced &&
          laserweb_rational_equals(numerator, denominator, field_num,
                                   field_den));
}

/* A missing playlist cadence is recoverable only from two agreeing parsed
 * HEVC rates. Keep explicit or contradictory descriptors authoritative. */
static int laserweb_bdmv_infer_hevc_rate(int format, int aspect,
                                        int avg_num, int avg_den,
                                        int real_num, int real_den) {
  static const int rates[] = {
      BLURAY_VIDEO_RATE_24000_1001, BLURAY_VIDEO_RATE_24,
      BLURAY_VIDEO_RATE_25, BLURAY_VIDEO_RATE_50,
      BLURAY_VIDEO_RATE_60000_1001,
  };
  unsigned index;
  if (!laserweb_rational_equals(avg_num, avg_den, real_num, real_den)) return 0;
  for (index = 0; index < sizeof(rates) / sizeof(rates[0]); index++) {
    if (laserweb_bdmv_descriptor_is_ultra_hd(format, rates[index], aspect) &&
        laserweb_bdmv_rate_matches(BLURAY_STREAM_TYPE_VIDEO_HEVC, format,
                                    rates[index], avg_num, avg_den)) {
      return rates[index];
    }
  }
  return 0;
}

#endif
