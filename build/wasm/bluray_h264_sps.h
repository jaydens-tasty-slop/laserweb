#ifndef LASERWEB_BLURAY_H264_SPS_H
#define LASERWEB_BLURAY_H264_SPS_H

#include <limits.h>
#include <stdint.h>

/*
 * This is deliberately an SPS coding-mode classification, not field order.
 * frame_mbs_only_flag proves frame-only coding. When it is clear, the SPS
 * permits field pictures and either picture-adaptive (PAFF) or macroblock-
 * adaptive (MBAFF) frame pictures; it does not prove top/bottom dominance for
 * any access unit.
 */
enum laserweb_h264_scan_mode {
  LASERWEB_H264_SCAN_UNKNOWN = 0,
  LASERWEB_H264_SCAN_FRAME_ONLY = 1,
  LASERWEB_H264_SCAN_FIELD_OR_FRAME = 2,
  LASERWEB_H264_SCAN_FIELD_OR_MBAFF = 3,
};

typedef struct laserweb_h264_bit_reader {
  const uint8_t *data;
  int size;
  int byte_index;
  int bit_index;
  int current_byte;
  int zero_bytes;
  int malformed;
} laserweb_h264_bit_reader;

typedef struct laserweb_h264_sps_info {
  int profile_idc;
  int compatibility_byte;
  int level_idc;
  int chroma_format_idc;
  int bit_depth;
  int width;
  int height;
  int frame_mbs_only_flag;
  int mb_adaptive_frame_field_flag;
  int scan_mode;
} laserweb_h264_sps_info;

static int laserweb_h264_next_rbsp_byte(laserweb_h264_bit_reader *reader) {
  if (reader == NULL || reader->malformed) return -1;
  while (reader->byte_index < reader->size) {
    int value = reader->data[reader->byte_index++];

    if (reader->zero_bytes >= 2) {
      if (value == 3) {
        /* An emulation-prevention byte must escape a byte in 0x00..0x03. */
        if (reader->byte_index >= reader->size ||
            reader->data[reader->byte_index] > 3) {
          reader->malformed = 1;
          return -1;
        }
        reader->zero_bytes = 0;
        continue;
      }
      /* 00 00 00/01/02 is not legal inside an escaped NAL payload. */
      if (value <= 2) {
        reader->malformed = 1;
        return -1;
      }
    }
    if (value == 0) {
      if (reader->zero_bytes < 2) reader->zero_bytes++;
    } else {
      reader->zero_bytes = 0;
    }
    return value;
  }
  return -1;
}

static int laserweb_h264_read_bit(laserweb_h264_bit_reader *reader,
                                  uint32_t *value) {
  if (reader == NULL || value == NULL) return 0;
  if (reader->bit_index >= 8) {
    reader->current_byte = laserweb_h264_next_rbsp_byte(reader);
    if (reader->current_byte < 0) return 0;
    reader->bit_index = 0;
  }
  *value = (uint32_t)((reader->current_byte >> (7 - reader->bit_index)) & 1);
  reader->bit_index++;
  return 1;
}

static int laserweb_h264_read_bits(laserweb_h264_bit_reader *reader, int count,
                                   uint32_t *value) {
  uint32_t result = 0;
  int index;

  if (reader == NULL || count < 0 || count > 32 || value == NULL) return 0;
  for (index = 0; index < count; index++) {
    uint32_t bit;
    if (!laserweb_h264_read_bit(reader, &bit)) return 0;
    result = (result << 1) | bit;
  }
  *value = result;
  return 1;
}

static int laserweb_h264_read_ue(laserweb_h264_bit_reader *reader,
                                 uint32_t *value) {
  uint32_t bit;
  uint32_t suffix;
  int zero_bits = 0;

  if (reader == NULL || value == NULL) return 0;
  do {
    if (!laserweb_h264_read_bit(reader, &bit)) return 0;
    if (bit == 0 && ++zero_bits >= 31) return 0;
  } while (bit == 0);
  if (!laserweb_h264_read_bits(reader, zero_bits, &suffix)) return 0;
  *value = ((uint32_t)1 << zero_bits) - 1U + suffix;
  return 1;
}

static int laserweb_h264_read_se(laserweb_h264_bit_reader *reader,
                                 int32_t *value) {
  uint32_t encoded;
  if (reader == NULL || value == NULL ||
      !laserweb_h264_read_ue(reader, &encoded) || encoded > INT32_MAX) {
    return 0;
  }
  *value = (encoded & 1U) != 0 ? (int32_t)((encoded + 1U) / 2U)
                               : -(int32_t)(encoded / 2U);
  return 1;
}

static int laserweb_h264_skip_scaling_list(laserweb_h264_bit_reader *reader,
                                           int count) {
  int last_scale = 8;
  int next_scale = 8;
  int index;

  if (reader == NULL || count < 0) return 0;
  for (index = 0; index < count; index++) {
    if (next_scale != 0) {
      int32_t delta_scale;
      if (!laserweb_h264_read_se(reader, &delta_scale)) return 0;
      next_scale = (last_scale + delta_scale) % 256;
      if (next_scale < 0) next_scale += 256;
    }
    if (next_scale != 0) last_scale = next_scale;
  }
  return 1;
}

static int laserweb_h264_profile_has_chroma_syntax(int profile_idc) {
  switch (profile_idc) {
    case 44:
    case 83:
    case 86:
    case 100:
    case 110:
    case 118:
    case 122:
    case 128:
    case 134:
    case 135:
    case 138:
    case 139:
    case 244:
      return 1;
    default:
      return 0;
  }
}

static int laserweb_parse_h264_sps(const uint8_t *sps, int size,
                                   laserweb_h264_sps_info *info) {
  laserweb_h264_bit_reader reader = {0};
  laserweb_h264_sps_info parsed = {0};
  uint32_t profile_idc;
  uint32_t compatibility_byte;
  uint32_t level_idc;
  uint32_t ignored;
  uint32_t chroma_format_idc = 1;
  uint32_t bit_depth_luma_minus8 = 0;
  uint32_t bit_depth_chroma_minus8 = 0;
  uint32_t pic_order_cnt_type;
  uint32_t width_in_mbs_minus1;
  uint32_t height_in_map_units_minus1;
  uint32_t frame_mbs_only_flag;
  uint32_t mb_adaptive_frame_field_flag = 0;
  uint32_t frame_cropping_flag;
  uint32_t crop_left = 0;
  uint32_t crop_right = 0;
  uint32_t crop_top = 0;
  uint32_t crop_bottom = 0;
  uint64_t horizontal_crop;
  uint64_t vertical_crop;
  uint64_t width;
  uint64_t height;
  uint64_t frame_height_multiplier;
  int index;

  if (sps == NULL || info == NULL || size < 5 ||
      (sps[0] & 0x80) != 0 || (sps[0] & 0x60) == 0 ||
      (sps[0] & 0x1f) != 7) {
    return 0;
  }
  reader.data = sps + 1;
  reader.size = size - 1;
  reader.bit_index = 8;
  if (!laserweb_h264_read_bits(&reader, 8, &profile_idc) ||
      !laserweb_h264_read_bits(&reader, 8, &compatibility_byte) ||
      !laserweb_h264_read_bits(&reader, 8, &level_idc) ||
      (compatibility_byte & 3U) != 0 ||
      !laserweb_h264_read_ue(&reader, &ignored)) {
    return 0;
  }
  if (laserweb_h264_profile_has_chroma_syntax((int)profile_idc)) {
    uint32_t scaling_matrix_present;
    if (!laserweb_h264_read_ue(&reader, &chroma_format_idc) ||
        chroma_format_idc > 3) {
      return 0;
    }
    if (chroma_format_idc == 3 &&
        !laserweb_h264_read_bit(&reader, &ignored)) {
      return 0;
    }
    if (!laserweb_h264_read_ue(&reader, &bit_depth_luma_minus8) ||
        !laserweb_h264_read_ue(&reader, &bit_depth_chroma_minus8) ||
        !laserweb_h264_read_bit(&reader, &ignored) ||
        !laserweb_h264_read_bit(&reader, &scaling_matrix_present)) {
      return 0;
    }
    if (scaling_matrix_present != 0) {
      int scaling_lists = chroma_format_idc == 3 ? 12 : 8;
      for (index = 0; index < scaling_lists; index++) {
        uint32_t present;
        if (!laserweb_h264_read_bit(&reader, &present)) return 0;
        if (present != 0 && !laserweb_h264_skip_scaling_list(
                                &reader, index < 6 ? 16 : 64)) {
          return 0;
        }
      }
    }
  }
  if (!laserweb_h264_read_ue(&reader, &ignored) ||
      !laserweb_h264_read_ue(&reader, &pic_order_cnt_type)) {
    return 0;
  }
  if (pic_order_cnt_type == 0) {
    if (!laserweb_h264_read_ue(&reader, &ignored)) return 0;
  } else if (pic_order_cnt_type == 1) {
    uint32_t cycle_count;
    int32_t signed_ignored;
    if (!laserweb_h264_read_bit(&reader, &ignored) ||
        !laserweb_h264_read_se(&reader, &signed_ignored) ||
        !laserweb_h264_read_se(&reader, &signed_ignored) ||
        !laserweb_h264_read_ue(&reader, &cycle_count) || cycle_count > 255) {
      return 0;
    }
    for (index = 0; index < (int)cycle_count; index++) {
      if (!laserweb_h264_read_se(&reader, &signed_ignored)) return 0;
    }
  } else if (pic_order_cnt_type > 2) {
    return 0;
  }
  if (!laserweb_h264_read_ue(&reader, &ignored) ||
      !laserweb_h264_read_bit(&reader, &ignored) ||
      !laserweb_h264_read_ue(&reader, &width_in_mbs_minus1) ||
      !laserweb_h264_read_ue(&reader, &height_in_map_units_minus1) ||
      !laserweb_h264_read_bit(&reader, &frame_mbs_only_flag)) {
    return 0;
  }
  if (frame_mbs_only_flag == 0 &&
      !laserweb_h264_read_bit(&reader, &mb_adaptive_frame_field_flag)) {
    return 0;
  }
  if (!laserweb_h264_read_bit(&reader, &ignored) ||
      !laserweb_h264_read_bit(&reader, &frame_cropping_flag)) {
    return 0;
  }
  if (frame_cropping_flag != 0 &&
      (!laserweb_h264_read_ue(&reader, &crop_left) ||
       !laserweb_h264_read_ue(&reader, &crop_right) ||
       !laserweb_h264_read_ue(&reader, &crop_top) ||
       !laserweb_h264_read_ue(&reader, &crop_bottom))) {
    return 0;
  }
  /* vui_parameters_present_flag is part of the mandatory SPS tail. */
  if (!laserweb_h264_read_bit(&reader, &ignored)) return 0;

  if (chroma_format_idc != 1 || bit_depth_luma_minus8 != 0 ||
      bit_depth_chroma_minus8 != 0 || width_in_mbs_minus1 > 32767 ||
      height_in_map_units_minus1 > 32767) {
    return 0;
  }
  frame_height_multiplier = 2U - frame_mbs_only_flag;
  width = ((uint64_t)width_in_mbs_minus1 + 1U) * 16U;
  height = ((uint64_t)height_in_map_units_minus1 + 1U) *
           frame_height_multiplier * 16U;
  horizontal_crop = ((uint64_t)crop_left + (uint64_t)crop_right) * 2U;
  vertical_crop = ((uint64_t)crop_top + (uint64_t)crop_bottom) * 2U *
                  frame_height_multiplier;
  if (horizontal_crop >= width || vertical_crop >= height) return 0;
  width -= horizontal_crop;
  height -= vertical_crop;
  if (width == 0 || height == 0 || width > INT_MAX || height > INT_MAX) {
    return 0;
  }

  parsed.profile_idc = (int)profile_idc;
  parsed.compatibility_byte = (int)compatibility_byte;
  parsed.level_idc = (int)level_idc;
  parsed.chroma_format_idc = (int)chroma_format_idc;
  parsed.bit_depth = (int)bit_depth_luma_minus8 + 8;
  parsed.width = (int)width;
  parsed.height = (int)height;
  parsed.frame_mbs_only_flag = (int)frame_mbs_only_flag;
  parsed.mb_adaptive_frame_field_flag =
      (int)mb_adaptive_frame_field_flag;
  parsed.scan_mode = frame_mbs_only_flag != 0
                         ? LASERWEB_H264_SCAN_FRAME_ONLY
                         : (mb_adaptive_frame_field_flag != 0
                                ? LASERWEB_H264_SCAN_FIELD_OR_MBAFF
                                : LASERWEB_H264_SCAN_FIELD_OR_FRAME);
  *info = parsed;
  return 1;
}

#endif
