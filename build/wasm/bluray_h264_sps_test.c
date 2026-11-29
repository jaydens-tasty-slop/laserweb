#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "bluray_bdmv_mode.h"

#define CHECK(expression)                                                      \
  do {                                                                         \
    if (!(expression)) {                                                       \
      fprintf(stderr, "SPS test failed at line %d: %s\n", __LINE__,           \
              #expression);                                                    \
      return 1;                                                                \
    }                                                                          \
  } while (0)

typedef struct laserweb_test_bit_writer {
  uint8_t bytes[256];
  int bits;
} laserweb_test_bit_writer;

typedef struct laserweb_test_sps_options {
  uint32_t width_in_mbs_minus1;
  uint32_t height_in_map_units_minus1;
  uint32_t frame_mbs_only_flag;
  uint32_t mb_adaptive_frame_field_flag;
  uint32_t crop_left;
  uint32_t crop_right;
  uint32_t crop_top;
  uint32_t crop_bottom;
  uint32_t chroma_format_idc;
  uint32_t bit_depth_luma_minus8;
  uint32_t bit_depth_chroma_minus8;
} laserweb_test_sps_options;

static int laserweb_test_put_bit(laserweb_test_bit_writer *writer,
                                 uint32_t value) {
  int byte_index;
  int shift;

  if (writer == NULL || writer->bits < 0 ||
      writer->bits >= (int)sizeof(writer->bytes) * 8) {
    return 0;
  }
  byte_index = writer->bits / 8;
  shift = 7 - writer->bits % 8;
  if ((value & 1U) != 0) writer->bytes[byte_index] |= (uint8_t)(1U << shift);
  writer->bits++;
  return 1;
}

static int laserweb_test_put_bits(laserweb_test_bit_writer *writer,
                                  uint32_t value, int count) {
  int index;

  if (writer == NULL || count < 0 || count > 32) return 0;
  for (index = count - 1; index >= 0; index--) {
    if (!laserweb_test_put_bit(writer, value >> index)) return 0;
  }
  return 1;
}

static int laserweb_test_put_ue(laserweb_test_bit_writer *writer,
                                uint32_t value) {
  uint64_t code_num = (uint64_t)value + 1U;
  int leading_zero_bits = 0;
  int index;

  while ((code_num >> (leading_zero_bits + 1)) != 0) leading_zero_bits++;
  for (index = 0; index < leading_zero_bits; index++) {
    if (!laserweb_test_put_bit(writer, 0)) return 0;
  }
  return laserweb_test_put_bits(writer, (uint32_t)code_num,
                                leading_zero_bits + 1);
}

static int laserweb_test_escape_sps(const laserweb_test_bit_writer *writer,
                                    uint8_t *output, int capacity) {
  int input_size;
  int output_size = 1;
  int zero_bytes = 0;
  int index;

  if (writer == NULL || output == NULL || capacity < 2 || writer->bits <= 0 ||
      writer->bits % 8 != 0) {
    return 0;
  }
  output[0] = 0x67;
  input_size = writer->bits / 8;
  for (index = 0; index < input_size; index++) {
    uint8_t value = writer->bytes[index];
    if (zero_bytes >= 2 && value <= 3) {
      if (output_size >= capacity) return 0;
      output[output_size++] = 3;
      zero_bytes = 0;
    }
    if (output_size >= capacity) return 0;
    output[output_size++] = value;
    if (value == 0) {
      if (zero_bytes < 2) zero_bytes++;
    } else {
      zero_bytes = 0;
    }
  }
  return output_size;
}

static int laserweb_test_make_sps(laserweb_test_sps_options options,
                                  uint8_t *output, int capacity) {
  laserweb_test_bit_writer writer = {0};
  uint32_t crop = options.crop_left != 0 || options.crop_right != 0 ||
                  options.crop_top != 0 || options.crop_bottom != 0;

  if (!laserweb_test_put_bits(&writer, 100, 8) ||
      !laserweb_test_put_bits(&writer, 0, 8) ||
      !laserweb_test_put_bits(&writer, 41, 8) ||
      !laserweb_test_put_ue(&writer, 0) ||
      !laserweb_test_put_ue(&writer, options.chroma_format_idc) ||
      !laserweb_test_put_ue(&writer, options.bit_depth_luma_minus8) ||
      !laserweb_test_put_ue(&writer, options.bit_depth_chroma_minus8) ||
      !laserweb_test_put_bit(&writer, 0) ||
      !laserweb_test_put_bit(&writer, 0) ||
      !laserweb_test_put_ue(&writer, 0) ||
      !laserweb_test_put_ue(&writer, 0) ||
      !laserweb_test_put_ue(&writer, 0) ||
      !laserweb_test_put_ue(&writer, 2) ||
      !laserweb_test_put_bit(&writer, 0) ||
      !laserweb_test_put_ue(&writer, options.width_in_mbs_minus1) ||
      !laserweb_test_put_ue(&writer, options.height_in_map_units_minus1) ||
      !laserweb_test_put_bit(&writer, options.frame_mbs_only_flag)) {
    return 0;
  }
  if (options.frame_mbs_only_flag == 0 &&
      !laserweb_test_put_bit(&writer,
                             options.mb_adaptive_frame_field_flag)) {
    return 0;
  }
  if (!laserweb_test_put_bit(&writer, 1) ||
      !laserweb_test_put_bit(&writer, crop)) {
    return 0;
  }
  if (crop &&
      (!laserweb_test_put_ue(&writer, options.crop_left) ||
       !laserweb_test_put_ue(&writer, options.crop_right) ||
       !laserweb_test_put_ue(&writer, options.crop_top) ||
       !laserweb_test_put_ue(&writer, options.crop_bottom))) {
    return 0;
  }
  /* No VUI, followed by rbsp_stop_one_bit and zero alignment bits. */
  if (!laserweb_test_put_bit(&writer, 0) ||
      !laserweb_test_put_bit(&writer, 1)) {
    return 0;
  }
  while (writer.bits % 8 != 0) {
    if (!laserweb_test_put_bit(&writer, 0)) return 0;
  }
  return laserweb_test_escape_sps(&writer, output, capacity);
}

static int laserweb_test_expected_sps(laserweb_test_sps_options options,
                                      int expected_width,
                                      int expected_height,
                                      int expected_scan_mode) {
  uint8_t sps[320];
  laserweb_h264_sps_info info = {0};
  int size = laserweb_test_make_sps(options, sps, sizeof(sps));

  CHECK(size > 0);
  CHECK(laserweb_parse_h264_sps(sps, size, &info));
  CHECK(info.profile_idc == 100);
  CHECK(info.compatibility_byte == 0);
  CHECK(info.level_idc == 41);
  CHECK(info.chroma_format_idc == 1);
  CHECK(info.bit_depth == 8);
  CHECK(info.width == expected_width);
  CHECK(info.height == expected_height);
  CHECK(info.frame_mbs_only_flag == (int)options.frame_mbs_only_flag);
  CHECK(info.mb_adaptive_frame_field_flag ==
        (int)options.mb_adaptive_frame_field_flag);
  CHECK(info.scan_mode == expected_scan_mode);
  return 0;
}

static int laserweb_test_rbsp_escaping(void) {
  const uint8_t escaped[] = {0, 0, 3, 0, 0, 3, 1};
  const uint8_t trailing_escape[] = {0, 0, 3};
  const uint8_t invalid_escape[] = {0, 0, 3, 4};
  const uint8_t unescaped_start_code[] = {0, 0, 1};
  laserweb_h264_bit_reader reader = {0};

  reader.data = escaped;
  reader.size = (int)sizeof(escaped);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 1);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == -1);
  CHECK(!reader.malformed);

  memset(&reader, 0, sizeof(reader));
  reader.data = trailing_escape;
  reader.size = (int)sizeof(trailing_escape);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == -1);
  CHECK(reader.malformed);

  memset(&reader, 0, sizeof(reader));
  reader.data = invalid_escape;
  reader.size = (int)sizeof(invalid_escape);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == -1);
  CHECK(reader.malformed);

  memset(&reader, 0, sizeof(reader));
  reader.data = unescaped_start_code;
  reader.size = (int)sizeof(unescaped_start_code);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == 0);
  CHECK(laserweb_h264_next_rbsp_byte(&reader) == -1);
  CHECK(reader.malformed);
  return 0;
}

static int laserweb_test_bdmv_modes(void) {
  static const struct {
    int format;
    int rate;
    int aspect;
    int width;
    int height;
    int frame_num;
    int frame_den;
    int field_num;
    int field_den;
  } modes[] = {
      {BLURAY_VIDEO_FORMAT_1080I, BLURAY_VIDEO_RATE_30000_1001,
       BLURAY_ASPECT_RATIO_16_9, 1920, 1080, 30000, 1001, 60000, 1001},
      {BLURAY_VIDEO_FORMAT_1080I, BLURAY_VIDEO_RATE_25,
       BLURAY_ASPECT_RATIO_16_9, 1920, 1080, 25, 1, 50, 1},
      {BLURAY_VIDEO_FORMAT_1080P, BLURAY_VIDEO_RATE_24000_1001,
       BLURAY_ASPECT_RATIO_16_9, 1920, 1080, 24000, 1001, 24000, 1001},
      {BLURAY_VIDEO_FORMAT_1080P, BLURAY_VIDEO_RATE_24,
       BLURAY_ASPECT_RATIO_16_9, 1920, 1080, 24, 1, 24, 1},
      {BLURAY_VIDEO_FORMAT_1080I, BLURAY_VIDEO_RATE_30000_1001,
       BLURAY_ASPECT_RATIO_16_9, 1440, 1080, 30000, 1001, 60000, 1001},
      {BLURAY_VIDEO_FORMAT_1080I, BLURAY_VIDEO_RATE_25,
       BLURAY_ASPECT_RATIO_16_9, 1440, 1080, 25, 1, 50, 1},
      {BLURAY_VIDEO_FORMAT_1080P, BLURAY_VIDEO_RATE_24000_1001,
       BLURAY_ASPECT_RATIO_16_9, 1440, 1080, 24000, 1001, 24000, 1001},
      {BLURAY_VIDEO_FORMAT_1080P, BLURAY_VIDEO_RATE_24,
       BLURAY_ASPECT_RATIO_16_9, 1440, 1080, 24, 1, 24, 1},
      {BLURAY_VIDEO_FORMAT_720P, BLURAY_VIDEO_RATE_60000_1001,
       BLURAY_ASPECT_RATIO_16_9, 1280, 720, 60000, 1001, 60000, 1001},
      {BLURAY_VIDEO_FORMAT_720P, BLURAY_VIDEO_RATE_50,
       BLURAY_ASPECT_RATIO_16_9, 1280, 720, 50, 1, 50, 1},
      {BLURAY_VIDEO_FORMAT_720P, BLURAY_VIDEO_RATE_24000_1001,
       BLURAY_ASPECT_RATIO_16_9, 1280, 720, 24000, 1001, 24000, 1001},
      {BLURAY_VIDEO_FORMAT_720P, BLURAY_VIDEO_RATE_24,
       BLURAY_ASPECT_RATIO_16_9, 1280, 720, 24, 1, 24, 1},
      {BLURAY_VIDEO_FORMAT_480I, BLURAY_VIDEO_RATE_30000_1001,
       BLURAY_ASPECT_RATIO_4_3, 720, 480, 30000, 1001, 60000, 1001},
      {BLURAY_VIDEO_FORMAT_576I, BLURAY_VIDEO_RATE_25,
       BLURAY_ASPECT_RATIO_16_9, 720, 576, 25, 1, 50, 1},
  };
  static const struct {
    int rate;
    int numerator;
    int denominator;
  } uhd_rates[] = {
      {BLURAY_VIDEO_RATE_24000_1001, 24000, 1001},
      {BLURAY_VIDEO_RATE_24, 24, 1},
      {BLURAY_VIDEO_RATE_25, 25, 1},
      {BLURAY_VIDEO_RATE_50, 50, 1},
      {BLURAY_VIDEO_RATE_60000_1001, 60000, 1001},
      {BLURAY_VIDEO_RATE_60000_1001, 60, 1},
  };
  static const int uhd_formats[] = {
      BLURAY_VIDEO_FORMAT_1080P,
      BLURAY_VIDEO_FORMAT_2160P,
  };
  unsigned index;
  unsigned format_index;

  CHECK(laserweb_bdmv_infer_hevc_rate(BLURAY_VIDEO_FORMAT_2160P,
      BLURAY_ASPECT_RATIO_16_9, 60, 1, 60, 1) == BLURAY_VIDEO_RATE_60000_1001);
  CHECK(laserweb_bdmv_infer_hevc_rate(BLURAY_VIDEO_FORMAT_2160P,
      BLURAY_ASPECT_RATIO_16_9, 24, 1, 24, 1) == BLURAY_VIDEO_RATE_24);
  CHECK(laserweb_bdmv_infer_hevc_rate(BLURAY_VIDEO_FORMAT_2160P,
      BLURAY_ASPECT_RATIO_16_9, 60, 1, 60000, 1001) == 0);
  CHECK(laserweb_bdmv_infer_hevc_rate(BLURAY_VIDEO_FORMAT_2160P,
      BLURAY_ASPECT_RATIO_16_9, 0, 0, 60, 1) == 0);
  CHECK(laserweb_bdmv_infer_hevc_rate(BLURAY_VIDEO_FORMAT_2160P,
      BLURAY_ASPECT_RATIO_16_9, 30, 1, 30, 1) == 0);
  CHECK(laserweb_bdmv_infer_hevc_rate(BLURAY_VIDEO_FORMAT_720P,
      BLURAY_ASPECT_RATIO_16_9, 60, 1, 60, 1) == 0);
  CHECK(laserweb_bdmv_infer_hevc_rate(BLURAY_VIDEO_FORMAT_2160P,
      BLURAY_ASPECT_RATIO_4_3, 60, 1, 60, 1) == 0);

  for (index = 0; index < sizeof(modes) / sizeof(modes[0]); index++) {
    int interlaced = laserweb_bdmv_is_interlaced(modes[index].format);
    CHECK(laserweb_bdmv_descriptor_is_conventional(
        modes[index].format, modes[index].rate, modes[index].aspect));
    CHECK(laserweb_bdmv_dimensions_match(BLURAY_STREAM_TYPE_VIDEO_H264,
                                         modes[index].format,
                                         modes[index].width,
                                         modes[index].height));
    CHECK(laserweb_bdmv_scan_matches(
        modes[index].format,
        interlaced ? LASERWEB_H264_SCAN_FIELD_OR_FRAME
                   : LASERWEB_H264_SCAN_FRAME_ONLY));
    if (interlaced) {
      CHECK(laserweb_bdmv_scan_matches(
          modes[index].format, LASERWEB_H264_SCAN_FIELD_OR_MBAFF));
    }
    CHECK(laserweb_bdmv_rate_matches(
        BLURAY_STREAM_TYPE_VIDEO_H264, modes[index].format,
        modes[index].rate, modes[index].frame_num, modes[index].frame_den));
    CHECK(laserweb_bdmv_rate_matches(
        BLURAY_STREAM_TYPE_VIDEO_H264, modes[index].format,
        modes[index].rate, modes[index].field_num, modes[index].field_den));
  }

  CHECK(!laserweb_bdmv_descriptor_is_conventional(
      BLURAY_VIDEO_FORMAT_480P, BLURAY_VIDEO_RATE_60000_1001,
      BLURAY_ASPECT_RATIO_16_9));
  CHECK(!laserweb_bdmv_descriptor_is_conventional(
      BLURAY_VIDEO_FORMAT_576P, BLURAY_VIDEO_RATE_50,
      BLURAY_ASPECT_RATIO_16_9));
  CHECK(!laserweb_bdmv_descriptor_is_conventional(
      BLURAY_VIDEO_FORMAT_1080P, BLURAY_VIDEO_RATE_25,
      BLURAY_ASPECT_RATIO_16_9));
  CHECK(!laserweb_bdmv_descriptor_is_conventional(
      BLURAY_VIDEO_FORMAT_1080P, BLURAY_VIDEO_RATE_24, 0));
  CHECK(!laserweb_bdmv_descriptor_is_conventional(
      BLURAY_VIDEO_FORMAT_720P, BLURAY_VIDEO_RATE_24,
      BLURAY_ASPECT_RATIO_4_3));
  for (format_index = 0;
       format_index < sizeof(uhd_formats) / sizeof(uhd_formats[0]);
       format_index++) {
    for (index = 0; index < sizeof(uhd_rates) / sizeof(uhd_rates[0]);
         index++) {
      CHECK(laserweb_bdmv_descriptor_is_ultra_hd(
          uhd_formats[format_index], uhd_rates[index].rate,
          BLURAY_ASPECT_RATIO_16_9));
      CHECK(laserweb_bdmv_descriptor_is_supported(
          BLURAY_STREAM_TYPE_VIDEO_HEVC, uhd_formats[format_index],
          uhd_rates[index].rate, BLURAY_ASPECT_RATIO_16_9));
      CHECK(laserweb_bdmv_rate_matches(
          BLURAY_STREAM_TYPE_VIDEO_HEVC, uhd_formats[format_index],
          uhd_rates[index].rate, uhd_rates[index].numerator,
          uhd_rates[index].denominator));
    }
  }
  CHECK(!laserweb_bdmv_descriptor_is_supported(
      BLURAY_STREAM_TYPE_VIDEO_H264, BLURAY_VIDEO_FORMAT_2160P,
      BLURAY_VIDEO_RATE_24, BLURAY_ASPECT_RATIO_16_9));
  CHECK(laserweb_bdmv_descriptor_is_supported(
      BLURAY_STREAM_TYPE_VIDEO_HEVC, BLURAY_VIDEO_FORMAT_1080P,
      BLURAY_VIDEO_RATE_24, BLURAY_ASPECT_RATIO_16_9));
  CHECK(!laserweb_bdmv_descriptor_is_supported(
      BLURAY_STREAM_TYPE_VIDEO_HEVC, BLURAY_VIDEO_FORMAT_2160P,
      BLURAY_VIDEO_RATE_30000_1001, BLURAY_ASPECT_RATIO_16_9));
  CHECK(!laserweb_bdmv_descriptor_is_ultra_hd(
      BLURAY_VIDEO_FORMAT_2160P, BLURAY_VIDEO_RATE_24,
      BLURAY_ASPECT_RATIO_4_3));
  CHECK(laserweb_bdmv_dimensions_match(BLURAY_STREAM_TYPE_VIDEO_HEVC,
                                       BLURAY_VIDEO_FORMAT_2160P, 3840,
                                       2160));
  CHECK(laserweb_bdmv_dimensions_match(BLURAY_STREAM_TYPE_VIDEO_HEVC,
                                       BLURAY_VIDEO_FORMAT_1080P, 1920,
                                       1080));
  CHECK(!laserweb_bdmv_dimensions_match(BLURAY_STREAM_TYPE_VIDEO_HEVC,
                                        BLURAY_VIDEO_FORMAT_1080P, 1440,
                                        1080));
  CHECK(laserweb_bdmv_scan_matches(BLURAY_VIDEO_FORMAT_2160P,
                                    LASERWEB_H264_SCAN_FRAME_ONLY));
  CHECK(!laserweb_bdmv_dimensions_match(BLURAY_STREAM_TYPE_VIDEO_H264,
                                        BLURAY_VIDEO_FORMAT_1080I, 1920,
                                        1088));
  CHECK(!laserweb_bdmv_dimensions_match(BLURAY_STREAM_TYPE_VIDEO_H264,
                                        BLURAY_VIDEO_FORMAT_720P, 1920,
                                        1080));
  CHECK(!laserweb_bdmv_scan_matches(BLURAY_VIDEO_FORMAT_1080I,
                                     LASERWEB_H264_SCAN_FRAME_ONLY));
  CHECK(!laserweb_bdmv_scan_matches(BLURAY_VIDEO_FORMAT_1080P,
                                     LASERWEB_H264_SCAN_FIELD_OR_MBAFF));
  CHECK(!laserweb_bdmv_rate_matches(BLURAY_STREAM_TYPE_VIDEO_H264,
                                     BLURAY_VIDEO_FORMAT_1080I,
                                     BLURAY_VIDEO_RATE_30000_1001, 24, 1));
  CHECK(!laserweb_bdmv_rate_matches(BLURAY_STREAM_TYPE_VIDEO_H264,
                                     BLURAY_VIDEO_FORMAT_1080I,
                                     BLURAY_VIDEO_RATE_30000_1001, 30000, 0));
  return 0;
}

int main(void) {
  static const uint8_t fixture_sps[] = {
      0x67, 0x64, 0x00, 0x29, 0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5,
      0xc0, 0x5a, 0x81, 0x01, 0x00, 0xa0, 0x00, 0x00, 0x03, 0x00, 0x20,
      0x00, 0x00, 0x06, 0x1c, 0xcc, 0x00, 0x02, 0x62, 0x5a, 0x00, 0x00,
      0xe4, 0xe1, 0xd7, 0xbd, 0xc1, 0x99, 0x80, 0x00, 0x4c, 0x4b, 0x40,
      0x00, 0x1c, 0x9c, 0x3a, 0xf7, 0xb8, 0x0f, 0x18, 0x31, 0x96,
  };
  static const uint8_t interlaced_fixture_sps[] = {
      0x67, 0x64, 0x00, 0x29, 0xac, 0xd9, 0x40, 0x78, 0x04, 0x4f, 0xde,
      0x02, 0xd4, 0x08, 0x08, 0x05, 0x00, 0x00, 0x03, 0x03, 0xe9, 0x00,
      0x00, 0xea, 0x60, 0xe6, 0x60, 0x00, 0x13, 0x12, 0xd0, 0x00, 0x07,
      0x27, 0x0e, 0xbd, 0xee, 0x0c, 0xcc, 0x00, 0x02, 0x62, 0x5a, 0x00,
      0x00, 0xe4, 0xe1, 0xd7, 0xbd, 0xc0, 0xf8, 0xb1, 0x6c, 0xb0,
  };
  laserweb_test_sps_options progressive = {
      .width_in_mbs_minus1 = 119,
      .height_in_map_units_minus1 = 67,
      .frame_mbs_only_flag = 1,
      .crop_bottom = 4,
      .chroma_format_idc = 1,
  };
  laserweb_test_sps_options paff = {
      .width_in_mbs_minus1 = 44,
      .height_in_map_units_minus1 = 17,
      .frame_mbs_only_flag = 0,
      .mb_adaptive_frame_field_flag = 0,
      .chroma_format_idc = 1,
  };
  laserweb_test_sps_options mbaff = {
      .width_in_mbs_minus1 = 119,
      .height_in_map_units_minus1 = 33,
      .frame_mbs_only_flag = 0,
      .mb_adaptive_frame_field_flag = 1,
      .crop_bottom = 2,
      .chroma_format_idc = 1,
  };
  uint8_t valid[320];
  uint8_t damaged[320];
  laserweb_h264_sps_info sentinel;
  laserweb_h264_sps_info before;
  int valid_size;

  CHECK(laserweb_test_expected_sps(
            progressive, 1920, 1080, LASERWEB_H264_SCAN_FRAME_ONLY) == 0);
  CHECK(laserweb_test_expected_sps(
            paff, 720, 576, LASERWEB_H264_SCAN_FIELD_OR_FRAME) == 0);
  CHECK(laserweb_test_expected_sps(
            mbaff, 1920, 1080, LASERWEB_H264_SCAN_FIELD_OR_MBAFF) == 0);
  paff.height_in_map_units_minus1 = 14;
  CHECK(laserweb_test_expected_sps(
            paff, 720, 480, LASERWEB_H264_SCAN_FIELD_OR_FRAME) == 0);
  progressive.width_in_mbs_minus1 = 89;
  CHECK(laserweb_test_expected_sps(
            progressive, 1440, 1080, LASERWEB_H264_SCAN_FRAME_ONLY) == 0);

  memset(&sentinel, 0, sizeof(sentinel));
  CHECK(laserweb_parse_h264_sps(fixture_sps, (int)sizeof(fixture_sps),
                                &sentinel));
  CHECK(sentinel.width == 1920);
  CHECK(sentinel.height == 1080);
  CHECK(sentinel.scan_mode == LASERWEB_H264_SCAN_FRAME_ONLY);
  memset(&sentinel, 0, sizeof(sentinel));
  CHECK(laserweb_parse_h264_sps(interlaced_fixture_sps,
                                (int)sizeof(interlaced_fixture_sps),
                                &sentinel));
  CHECK(sentinel.width == 1920);
  CHECK(sentinel.height == 1080);
  CHECK(sentinel.frame_mbs_only_flag == 0);
  CHECK(sentinel.mb_adaptive_frame_field_flag == 1);
  CHECK(sentinel.scan_mode == LASERWEB_H264_SCAN_FIELD_OR_MBAFF);

  CHECK(laserweb_test_rbsp_escaping() == 0);
  CHECK(laserweb_test_bdmv_modes() == 0);

  progressive.width_in_mbs_minus1 = 119;
  valid_size = laserweb_test_make_sps(progressive, valid, sizeof(valid));
  CHECK(valid_size > 5);
  memset(&sentinel, 0x5a, sizeof(sentinel));
  before = sentinel;
  CHECK(!laserweb_parse_h264_sps(NULL, valid_size, &sentinel));
  CHECK(memcmp(&sentinel, &before, sizeof(sentinel)) == 0);
  CHECK(!laserweb_parse_h264_sps(valid, valid_size, NULL));
  CHECK(!laserweb_parse_h264_sps(valid, 4, &sentinel));
  CHECK(memcmp(&sentinel, &before, sizeof(sentinel)) == 0);

  memcpy(damaged, valid, (size_t)valid_size);
  damaged[0] |= 0x80;
  CHECK(!laserweb_parse_h264_sps(damaged, valid_size, &sentinel));
  memcpy(damaged, valid, (size_t)valid_size);
  damaged[0] = 0x07;
  CHECK(!laserweb_parse_h264_sps(damaged, valid_size, &sentinel));
  memcpy(damaged, valid, (size_t)valid_size);
  damaged[0] = 0x68;
  CHECK(!laserweb_parse_h264_sps(damaged, valid_size, &sentinel));
  memcpy(damaged, valid, (size_t)valid_size);
  damaged[2] |= 0x01;
  CHECK(!laserweb_parse_h264_sps(damaged, valid_size, &sentinel));

  progressive.width_in_mbs_minus1 = 32768;
  CHECK(laserweb_test_make_sps(progressive, damaged, sizeof(damaged)) > 0);
  CHECK(!laserweb_parse_h264_sps(
      damaged, laserweb_test_make_sps(progressive, damaged, sizeof(damaged)),
      &sentinel));
  progressive.width_in_mbs_minus1 = 119;
  progressive.crop_right = 960;
  CHECK(laserweb_test_make_sps(progressive, damaged, sizeof(damaged)) > 0);
  CHECK(!laserweb_parse_h264_sps(
      damaged, laserweb_test_make_sps(progressive, damaged, sizeof(damaged)),
      &sentinel));
  progressive.crop_right = 0;
  progressive.bit_depth_luma_minus8 = 2;
  CHECK(laserweb_test_make_sps(progressive, damaged, sizeof(damaged)) > 0);
  CHECK(!laserweb_parse_h264_sps(
      damaged, laserweb_test_make_sps(progressive, damaged, sizeof(damaged)),
      &sentinel));
  progressive.bit_depth_luma_minus8 = 0;
  progressive.chroma_format_idc = 2;
  CHECK(laserweb_test_make_sps(progressive, damaged, sizeof(damaged)) > 0);
  CHECK(!laserweb_parse_h264_sps(
      damaged, laserweb_test_make_sps(progressive, damaged, sizeof(damaged)),
      &sentinel));

  puts("H.264 SPS and conventional BDMV mode tests passed");
  return 0;
}
