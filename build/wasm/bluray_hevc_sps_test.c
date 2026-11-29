#include <assert.h>
#include <stdint.h>
#include <string.h>

#include "bluray_hevc_sps.h"

/* x265 Main 10, main-tier level 5.0, one layer and no temporal sub-layers. */
static const uint8_t main10_vps[] = {
    0x40, 0x01, 0x0c, 0x01, 0xff, 0xff, 0x02, 0x20,
    0x00, 0x00, 0x03, 0x00, 0x90, 0x00, 0x00, 0x03,
    0x00, 0x00, 0x03, 0x00, 0x96, 0x95, 0x90, 0x09,
};

/* x265 Main 10, compatibility 4, main-tier level 5.0, 3840x2160 4:2:0. */
static const uint8_t main10_sps[] = {
    0x42, 0x01, 0x01, 0x02, 0x20, 0x00, 0x00, 0x03,
    0x00, 0x90, 0x00, 0x00, 0x03, 0x00, 0x00, 0x03,
    0x00, 0x96, 0xa0, 0x01, 0xe0, 0x20, 0x02, 0x1c,
    0x4d, 0x96, 0x56, 0x49, 0x24, 0xca, 0xf0, 0x16,
    0xa0, 0x40, 0x41, 0x20, 0x80, 0x00, 0x00, 0x03,
    0x00, 0x80, 0x00, 0x00, 0x0c, 0x04,
};

static void make_uhd_parameter_sets(uint8_t *vps, uint8_t *sps) {
  memcpy(vps, main10_vps, sizeof(main10_vps));
  memcpy(sps, main10_sps, sizeof(main10_sps));
  vps[6] |= 0x20; /* general_tier_flag = High tier. */
  vps[20] = 153;  /* general_level_idc = Level 5.1. */
  sps[3] |= 0x20;
  sps[17] = 153;
}

static void test_generic_parameter_set_parsing(void) {
  laserweb_hevc_vps_info vps = {0};
  laserweb_hevc_sps_info sps = {0};
  uint8_t malformed_vps[sizeof(main10_vps)];
  uint8_t malformed_sps[sizeof(main10_sps)];

  assert(laserweb_parse_hevc_vps_ptl(main10_vps, sizeof(main10_vps), &vps));
  assert(vps.video_parameter_set_id == 0);
  assert(vps.max_layers_minus1 == 0);
  assert(vps.max_sub_layers_minus1 == 0);
  assert(vps.temporal_id_nesting_flag == 1);
  assert(vps.ptl.profile_space == 0);
  assert(vps.ptl.tier_flag == 0);
  assert(vps.ptl.profile_idc == 2);
  assert(vps.ptl.compatibility_flags == 4);
  assert(vps.ptl.constraint_indicator_flags[0] == 0x90);
  assert(vps.ptl.constraint_indicator_flags[1] == 0);
  assert(vps.ptl.constraint_indicator_flags[5] == 0);
  assert(vps.ptl.level_idc == 150);

  assert(laserweb_parse_hevc_sps_ptl(main10_sps, sizeof(main10_sps), &sps));
  assert(sps.video_parameter_set_id == 0);
  assert(sps.max_sub_layers_minus1 == 0);
  assert(sps.temporal_id_nesting_flag == 1);
  assert(sps.profile_space == 0);
  assert(sps.tier_flag == 0);
  assert(sps.profile_idc == 2);
  assert(sps.compatibility_flags == 4);
  assert(sps.constraint_indicator_flags[0] == 0x90);
  assert(sps.constraint_indicator_flags[1] == 0);
  assert(sps.constraint_indicator_flags[5] == 0);
  assert(sps.level_idc == 150);
  assert(sps.chroma_format_idc == 1);
  assert(sps.bit_depth == 10);
  assert(sps.width == 3840);
  assert(sps.height == 2160);

  memcpy(malformed_vps, main10_vps, sizeof(malformed_vps));
  malformed_vps[4] = 0xfe;
  assert(!laserweb_parse_hevc_vps_ptl(malformed_vps, sizeof(malformed_vps),
                                      &vps));
  memcpy(malformed_vps, main10_vps, sizeof(malformed_vps));
  malformed_vps[3] &= 0xfe;
  assert(!laserweb_parse_hevc_vps_ptl(malformed_vps, sizeof(malformed_vps),
                                      &vps));
  assert(!laserweb_parse_hevc_vps_ptl(main10_vps, 17, &vps));

  memcpy(malformed_sps, main10_sps, sizeof(malformed_sps));
  malformed_sps[8] = 4;
  assert(!laserweb_parse_hevc_sps_ptl(malformed_sps, sizeof(malformed_sps),
                                      &sps));
  assert(!laserweb_parse_hevc_sps_ptl(main10_sps, 20, &sps));
  memcpy(malformed_sps, main10_sps, sizeof(malformed_sps));
  malformed_sps[0] = 0x40;
  assert(!laserweb_parse_hevc_sps_ptl(malformed_sps, sizeof(malformed_sps),
                                      &sps));
  memcpy(malformed_sps, main10_sps, sizeof(malformed_sps));
  malformed_sps[1] = 0;
  assert(!laserweb_parse_hevc_sps_ptl(malformed_sps, sizeof(malformed_sps),
                                      &sps));
  memcpy(malformed_sps, main10_sps, sizeof(malformed_sps));
  malformed_sps[17] = 0;
  assert(!laserweb_parse_hevc_sps_ptl(malformed_sps, sizeof(malformed_sps),
                                      &sps));
  memcpy(malformed_sps, main10_sps, sizeof(malformed_sps));
  malformed_sps[3] = 0;
  assert(!laserweb_parse_hevc_sps_ptl(malformed_sps, sizeof(malformed_sps),
                                      &sps));
  memcpy(malformed_sps, main10_sps, sizeof(malformed_sps));
  malformed_sps[2] &= 0xfe;
  assert(!laserweb_parse_hevc_sps_ptl(malformed_sps, sizeof(malformed_sps),
                                      &sps));
}

static void test_strict_uhd_contract(void) {
  uint8_t vps[sizeof(main10_vps)];
  uint8_t sps[sizeof(main10_sps)];
  uint8_t changed_vps[sizeof(main10_vps)];
  uint8_t changed_sps[sizeof(main10_sps)];
  laserweb_hevc_sps_info info = {0};

  make_uhd_parameter_sets(vps, sps);
  assert(laserweb_validate_hevc_uhd_parameter_sets(
      vps, sizeof(vps), sps, sizeof(sps), &info));
  assert(info.profile_idc == 2);
  assert(info.tier_flag == 1);
  assert(info.level_idc == 153);
  assert(info.bit_depth == 10);
  assert(info.width == 3840);
  assert(info.height == 2160);
  assert(laserweb_validate_hevc_uhd_parameter_sets(
      vps, sizeof(vps), sps, sizeof(sps), NULL));

  /* Main tier / Level 5.0 is valid generic HEVC, but not the UHD contract. */
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      main10_vps, sizeof(main10_vps), main10_sps, sizeof(main10_sps), &info));

  memcpy(changed_vps, vps, sizeof(changed_vps));
  changed_vps[6] &= 0xdf;
  {
    laserweb_hevc_vps_info changed = {0};
    assert(laserweb_parse_hevc_vps_ptl(changed_vps, sizeof(changed_vps),
                                       &changed));
    assert(changed.ptl.tier_flag == 0);
  }
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      changed_vps, sizeof(changed_vps), sps, sizeof(sps), &info));
  memcpy(changed_sps, sps, sizeof(changed_sps));
  changed_sps[3] &= 0xdf;
  assert(laserweb_parse_hevc_sps_ptl(changed_sps, sizeof(changed_sps),
                                     &info));
  assert(info.tier_flag == 0);
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      vps, sizeof(vps), changed_sps, sizeof(changed_sps), &info));

  memcpy(changed_vps, vps, sizeof(changed_vps));
  changed_vps[20] = 150;
  {
    laserweb_hevc_vps_info changed = {0};
    assert(laserweb_parse_hevc_vps_ptl(changed_vps, sizeof(changed_vps),
                                       &changed));
    assert(changed.ptl.level_idc == 150);
  }
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      changed_vps, sizeof(changed_vps), sps, sizeof(sps), &info));
  memcpy(changed_sps, sps, sizeof(changed_sps));
  changed_sps[17] = 156;
  assert(laserweb_parse_hevc_sps_ptl(changed_sps, sizeof(changed_sps),
                                     &info));
  assert(info.level_idc == 156);
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      vps, sizeof(vps), changed_sps, sizeof(changed_sps), &info));

  memcpy(changed_vps, vps, sizeof(changed_vps));
  changed_vps[6] = (uint8_t)((changed_vps[6] & 0xe0U) | 1U);
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      changed_vps, sizeof(changed_vps), sps, sizeof(sps), &info));
  memcpy(changed_sps, sps, sizeof(changed_sps));
  changed_sps[3] = (uint8_t)((changed_sps[3] & 0xe0U) | 1U);
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      vps, sizeof(vps), changed_sps, sizeof(changed_sps), &info));

  /* Core profile/tier/level still match; reject inconsistent PTL details. */
  memcpy(changed_sps, sps, sizeof(changed_sps));
  changed_sps[4] = 0x60;
  assert(laserweb_parse_hevc_sps_ptl(changed_sps, sizeof(changed_sps),
                                     &info));
  assert(info.profile_idc == 2 && info.tier_flag == 1 &&
         info.level_idc == 153);
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      vps, sizeof(vps), changed_sps, sizeof(changed_sps), &info));
  memcpy(changed_sps, sps, sizeof(changed_sps));
  changed_sps[9] ^= 1;
  assert(laserweb_parse_hevc_sps_ptl(changed_sps, sizeof(changed_sps),
                                     &info));
  assert(info.profile_idc == 2 && info.tier_flag == 1 &&
         info.level_idc == 153);
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      vps, sizeof(vps), changed_sps, sizeof(changed_sps), &info));

  memcpy(changed_sps, sps, sizeof(changed_sps));
  changed_sps[2] = (uint8_t)(changed_sps[2] | 0x10U);
  assert(laserweb_parse_hevc_sps_ptl(changed_sps, sizeof(changed_sps), &info));
  assert(!laserweb_validate_hevc_uhd_parameter_sets(
      vps, sizeof(vps), changed_sps, sizeof(changed_sps), &info));
}

int main(void) {
  test_generic_parameter_set_parsing();
  test_strict_uhd_contract();
  return 0;
}
