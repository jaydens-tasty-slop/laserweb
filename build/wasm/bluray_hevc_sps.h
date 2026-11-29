#ifndef LASERWEB_BLURAY_HEVC_SPS_H
#define LASERWEB_BLURAY_HEVC_SPS_H

#include <stddef.h>
#include <stdint.h>

/*
 * The browser receives HEVC in Annex-B form, so it needs the profile-tier-
 * level fields from the SPS to construct the fully-qualified WebCodecs codec
 * string. A parser-only FFmpeg build may leave pixel format unset, so this
 * bounded prefix parser also verifies the coded raster, 4:2:0 chroma, and bit
 * depth. It stops before ordering and coding-tool syntax and never decodes.
 */
typedef struct laserweb_hevc_ptl_info {
  uint8_t profile_space;
  uint8_t tier_flag;
  uint8_t profile_idc;
  uint32_t compatibility_flags;
  uint8_t constraint_indicator_flags[6];
  uint8_t level_idc;
} laserweb_hevc_ptl_info;

typedef struct laserweb_hevc_vps_info {
  uint8_t video_parameter_set_id;
  uint8_t max_layers_minus1;
  uint8_t max_sub_layers_minus1;
  uint8_t temporal_id_nesting_flag;
  laserweb_hevc_ptl_info ptl;
} laserweb_hevc_vps_info;

typedef struct laserweb_hevc_sps_info {
  uint8_t video_parameter_set_id;
  uint8_t max_sub_layers_minus1;
  uint8_t temporal_id_nesting_flag;
  uint8_t profile_space;
  uint8_t tier_flag;
  uint8_t profile_idc;
  uint32_t compatibility_flags;
  uint8_t constraint_indicator_flags[6];
  uint8_t level_idc;
  uint8_t chroma_format_idc;
  uint8_t bit_depth;
  uint16_t width;
  uint16_t height;
} laserweb_hevc_sps_info;

typedef struct laserweb_hevc_bit_reader {
  const uint8_t *nal;
  int size;
  int offset;
  int zeroes;
  uint8_t current;
  int bits_remaining;
} laserweb_hevc_bit_reader;

static uint32_t laserweb_reverse_bits32(uint32_t value) {
  value = ((value & 0x55555555U) << 1) |
          ((value >> 1) & 0x55555555U);
  value = ((value & 0x33333333U) << 2) |
          ((value >> 2) & 0x33333333U);
  value = ((value & 0x0f0f0f0fU) << 4) |
          ((value >> 4) & 0x0f0f0f0fU);
  value = ((value & 0x00ff00ffU) << 8) |
          ((value >> 8) & 0x00ff00ffU);
  return (value << 16) | (value >> 16);
}

static int laserweb_hevc_next_rbsp_byte(const uint8_t *nal, int size,
                                         int *offset, int *zeroes,
                                         uint8_t *value) {
  while (*offset < size) {
    uint8_t byte = nal[(*offset)++];
    if (*zeroes >= 2 && byte == 3) {
      if (*offset >= size || nal[*offset] > 3) return 0;
      *zeroes = 0;
      continue;
    }
    if (*zeroes >= 2 && byte <= 2) return 0;
    *value = byte;
    *zeroes = byte == 0 ? *zeroes + 1 : 0;
    return 1;
  }
  return 0;
}

static int laserweb_hevc_read_bit(laserweb_hevc_bit_reader *reader,
                                  uint32_t *value) {
  if (reader == NULL || value == NULL) return 0;
  if (reader->bits_remaining == 0) {
    if (!laserweb_hevc_next_rbsp_byte(
            reader->nal, reader->size, &reader->offset, &reader->zeroes,
            &reader->current)) {
      return 0;
    }
    reader->bits_remaining = 8;
  }
  reader->bits_remaining--;
  *value = (reader->current >> reader->bits_remaining) & 1U;
  return 1;
}

static int laserweb_hevc_read_bits(laserweb_hevc_bit_reader *reader,
                                   int count, uint32_t *value) {
  uint32_t result = 0;
  int index;

  if (value == NULL || count < 0 || count > 32) return 0;
  for (index = 0; index < count; index++) {
    uint32_t bit;
    if (!laserweb_hevc_read_bit(reader, &bit)) return 0;
    result = (result << 1) | bit;
  }
  *value = result;
  return 1;
}

static int laserweb_hevc_skip_bits(laserweb_hevc_bit_reader *reader,
                                   int count) {
  uint32_t ignored;
  while (count > 0) {
    int chunk = count > 32 ? 32 : count;
    if (!laserweb_hevc_read_bits(reader, chunk, &ignored)) return 0;
    count -= chunk;
  }
  return 1;
}

static int laserweb_hevc_read_ue(laserweb_hevc_bit_reader *reader,
                                 uint32_t *value) {
  int leading_zeroes = 0;
  uint32_t bit;
  uint32_t suffix = 0;

  if (value == NULL) return 0;
  do {
    if (!laserweb_hevc_read_bit(reader, &bit)) return 0;
    if (bit == 0 && ++leading_zeroes > 30) return 0;
  } while (bit == 0);
  if (leading_zeroes > 0 &&
      !laserweb_hevc_read_bits(reader, leading_zeroes, &suffix)) {
    return 0;
  }
  *value = ((1U << leading_zeroes) - 1U) + suffix;
  return 1;
}

static int laserweb_parse_hevc_profile_tier_level(
    laserweb_hevc_bit_reader *reader, int max_sub_layers_minus1,
    laserweb_hevc_ptl_info *ptl) {
  uint8_t sub_layer_profile_present[6] = {0};
  uint8_t sub_layer_level_present[6] = {0};
  uint32_t raw_compatibility;
  uint32_t value;
  int index;

  if (reader == NULL || ptl == NULL || max_sub_layers_minus1 < 0 ||
      max_sub_layers_minus1 > 6 ||
      !laserweb_hevc_read_bits(reader, 2, &value)) {
    return 0;
  }
  ptl->profile_space = (uint8_t)value;
  if (!laserweb_hevc_read_bits(reader, 1, &value)) return 0;
  ptl->tier_flag = (uint8_t)value;
  if (!laserweb_hevc_read_bits(reader, 5, &value) || value == 0) return 0;
  ptl->profile_idc = (uint8_t)value;
  if (!laserweb_hevc_read_bits(reader, 32, &raw_compatibility)) return 0;
  ptl->compatibility_flags = laserweb_reverse_bits32(raw_compatibility);
  for (index = 0; index < 6; index++) {
    if (!laserweb_hevc_read_bits(reader, 8, &value)) return 0;
    ptl->constraint_indicator_flags[index] = (uint8_t)value;
  }
  if (!laserweb_hevc_read_bits(reader, 8, &value) || value == 0) return 0;
  ptl->level_idc = (uint8_t)value;

  for (index = 0; index < max_sub_layers_minus1; index++) {
    if (!laserweb_hevc_read_bits(reader, 1, &value)) return 0;
    sub_layer_profile_present[index] = (uint8_t)value;
    if (!laserweb_hevc_read_bits(reader, 1, &value)) return 0;
    sub_layer_level_present[index] = (uint8_t)value;
  }
  if (max_sub_layers_minus1 > 0 &&
      !laserweb_hevc_skip_bits(reader,
                               2 * (8 - max_sub_layers_minus1))) {
    return 0;
  }
  for (index = 0; index < max_sub_layers_minus1; index++) {
    if (sub_layer_profile_present[index] &&
        !laserweb_hevc_skip_bits(reader, 88)) {
      return 0;
    }
    if (sub_layer_level_present[index] &&
        !laserweb_hevc_skip_bits(reader, 8)) {
      return 0;
    }
  }
  return 1;
}

static int laserweb_parse_hevc_vps_ptl(const uint8_t *nal, int size,
                                        laserweb_hevc_vps_info *info) {
  laserweb_hevc_bit_reader reader;
  uint32_t value;

  if (nal == NULL || info == NULL || size < 18 || (nal[0] & 0x80) != 0 ||
      ((nal[0] >> 1) & 0x3f) != 32 ||
      (((nal[0] & 1) << 5) | (nal[1] >> 3)) != 0 ||
      (nal[1] & 7) == 0) {
    return 0;
  }
  reader = (laserweb_hevc_bit_reader){
      .nal = nal,
      .size = size,
      .offset = 2,
  };
  if (!laserweb_hevc_read_bits(&reader, 4, &value)) return 0;
  info->video_parameter_set_id = (uint8_t)value;
  if (!laserweb_hevc_skip_bits(&reader, 2) ||
      !laserweb_hevc_read_bits(&reader, 6, &value)) {
    return 0;
  }
  info->max_layers_minus1 = (uint8_t)value;
  if (!laserweb_hevc_read_bits(&reader, 3, &value) || value > 6) return 0;
  info->max_sub_layers_minus1 = (uint8_t)value;
  if (!laserweb_hevc_read_bits(&reader, 1, &value) ||
      (info->max_sub_layers_minus1 == 0 && value == 0)) {
    return 0;
  }
  info->temporal_id_nesting_flag = (uint8_t)value;
  if (!laserweb_hevc_read_bits(&reader, 16, &value) || value != 0xffffU) {
    return 0;
  }
  return laserweb_parse_hevc_profile_tier_level(
      &reader, info->max_sub_layers_minus1, &info->ptl);
}

static int laserweb_parse_hevc_sps_ptl(const uint8_t *nal, int size,
                                        laserweb_hevc_sps_info *info) {
  laserweb_hevc_bit_reader reader;
  laserweb_hevc_ptl_info ptl;
  uint32_t value;
  uint32_t width;
  uint32_t height;
  uint32_t chroma_format;
  uint32_t bit_depth_luma_minus8;
  uint32_t bit_depth_chroma_minus8;
  uint64_t crop_width = 0;
  uint64_t crop_height = 0;
  int index;

  if (nal == NULL || info == NULL || size < 18 || (nal[0] & 0x80) != 0 ||
      ((nal[0] >> 1) & 0x3f) != 33 ||
      (((nal[0] & 1) << 5) | (nal[1] >> 3)) != 0 ||
      (nal[1] & 7) == 0) {
    return 0;
  }
  reader = (laserweb_hevc_bit_reader){
      .nal = nal,
      .size = size,
      .offset = 2,
  };
  if (!laserweb_hevc_read_bits(&reader, 4, &value)) return 0;
  info->video_parameter_set_id = (uint8_t)value;
  if (!laserweb_hevc_read_bits(&reader, 3, &value) || value > 6) return 0;
  info->max_sub_layers_minus1 = (uint8_t)value;
  if (!laserweb_hevc_read_bits(&reader, 1, &value) ||
      (info->max_sub_layers_minus1 == 0 && value == 0)) {
    return 0;
  }
  info->temporal_id_nesting_flag = (uint8_t)value;
  if (!laserweb_parse_hevc_profile_tier_level(
          &reader, info->max_sub_layers_minus1, &ptl)) {
    return 0;
  }
  info->profile_space = ptl.profile_space;
  info->tier_flag = ptl.tier_flag;
  info->profile_idc = ptl.profile_idc;
  info->compatibility_flags = ptl.compatibility_flags;
  for (index = 0; index < 6; index++) {
    info->constraint_indicator_flags[index] =
        ptl.constraint_indicator_flags[index];
  }
  info->level_idc = ptl.level_idc;

  if (!laserweb_hevc_read_ue(&reader, &value) || value > 15 ||
      !laserweb_hevc_read_ue(&reader, &chroma_format) || chroma_format > 3) {
    return 0;
  }
  if (chroma_format == 3 && !laserweb_hevc_skip_bits(&reader, 1)) return 0;
  if (!laserweb_hevc_read_ue(&reader, &width) || width == 0 || width > 65535 ||
      !laserweb_hevc_read_ue(&reader, &height) || height == 0 ||
      height > 65535 || !laserweb_hevc_read_bits(&reader, 1, &value)) {
    return 0;
  }
  if (value != 0) {
    uint32_t left;
    uint32_t right;
    uint32_t top;
    uint32_t bottom;
    uint32_t sub_width = chroma_format == 1 || chroma_format == 2 ? 2 : 1;
    uint32_t sub_height = chroma_format == 1 ? 2 : 1;
    if (!laserweb_hevc_read_ue(&reader, &left) ||
        !laserweb_hevc_read_ue(&reader, &right) ||
        !laserweb_hevc_read_ue(&reader, &top) ||
        !laserweb_hevc_read_ue(&reader, &bottom)) {
      return 0;
    }
    crop_width = (uint64_t)sub_width * ((uint64_t)left + right);
    crop_height = (uint64_t)sub_height * ((uint64_t)top + bottom);
    if (crop_width >= width || crop_height >= height) return 0;
  }
  if (!laserweb_hevc_read_ue(&reader, &bit_depth_luma_minus8) ||
      !laserweb_hevc_read_ue(&reader, &bit_depth_chroma_minus8) ||
      bit_depth_luma_minus8 > 8 ||
      bit_depth_luma_minus8 != bit_depth_chroma_minus8) {
    return 0;
  }
  width -= (uint32_t)crop_width;
  height -= (uint32_t)crop_height;
  info->chroma_format_idc = (uint8_t)chroma_format;
  info->bit_depth = (uint8_t)(bit_depth_luma_minus8 + 8);
  info->width = (uint16_t)width;
  info->height = (uint16_t)height;
  return 1;
}

static int laserweb_hevc_ptl_matches_sps(
    const laserweb_hevc_ptl_info *vps_ptl,
    const laserweb_hevc_sps_info *sps) {
  int index;

  if (vps_ptl == NULL || sps == NULL ||
      vps_ptl->profile_space != sps->profile_space ||
      vps_ptl->tier_flag != sps->tier_flag ||
      vps_ptl->profile_idc != sps->profile_idc ||
      vps_ptl->compatibility_flags != sps->compatibility_flags ||
      vps_ptl->level_idc != sps->level_idc) {
    return 0;
  }
  for (index = 0; index < 6; index++) {
    if (vps_ptl->constraint_indicator_flags[index] !=
        sps->constraint_indicator_flags[index]) {
      return 0;
    }
  }
  return 1;
}

/*
 * Ultra HD Blu-ray HEVC is deliberately stricter than generic HEVC parsing:
 * both parameter sets must independently signal Main 10, High tier, Level
 * 5.1, and their general_profile_tier_level() fields must agree. The SPS must
 * also reference the supplied VPS and may not advertise more temporal
 * sub-layers than it.
 */
static inline int laserweb_validate_hevc_uhd_parameter_sets(
    const uint8_t *vps_nal, int vps_size, const uint8_t *sps_nal,
    int sps_size, laserweb_hevc_sps_info *sps_info) {
  laserweb_hevc_vps_info vps = {0};
  laserweb_hevc_sps_info sps = {0};

  if (!laserweb_parse_hevc_vps_ptl(vps_nal, vps_size, &vps) ||
      !laserweb_parse_hevc_sps_ptl(sps_nal, sps_size, &sps) ||
      vps.video_parameter_set_id != sps.video_parameter_set_id ||
      sps.max_sub_layers_minus1 > vps.max_sub_layers_minus1 ||
      !laserweb_hevc_ptl_matches_sps(&vps.ptl, &sps) ||
      vps.ptl.profile_space != 0 || vps.ptl.profile_idc != 2 ||
      vps.ptl.tier_flag != 1 || vps.ptl.level_idc != 153) {
    return 0;
  }
  if (sps_info != NULL) *sps_info = sps;
  return 1;
}

#endif
