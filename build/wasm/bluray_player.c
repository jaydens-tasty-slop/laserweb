/*
 * LASERWEB clear Blu-ray title reader and MPEG-TS bridge.
 *
 * libbluray owns playlist/title navigation over the synchronous 2 KiB sector
 * callback. FFmpeg demuxes one selected title, frames every BD-ROM video and
 * audio codec, and decodes audio to planar float PCM. Video decoding remains
 * in the browser, using WebCodecs when available and the bounded FFmpeg video
 * module otherwise. No AACS, BD+, BD-J, filesystem, network, or thread path
 * is present in this build.
 *
 * Data returned by a pump event remains valid only until the next pump, seek,
 * title selection, or close. The Worker must copy it synchronously and must
 * not retain a view into growable WebAssembly memory.
 */

#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "bluray_h264_sps.h"
#include "bluray_hevc_sps.h"

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavformat/avio.h>
#include <libavutil/channel_layout.h>
#include <libavutil/error.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/mathematics.h>
#include <libavutil/mem.h>
#include <libavutil/pixfmt.h>
#include <libavutil/samplefmt.h>
#include <libbluray/bluray.h>
#include <libbluray/disc/laserweb_sector_bridge.h>
#include <libswresample/swresample.h>

#include "bluray_bdmv_mode.h"

#define LASERWEB_BLURAY_AVIO_BUFFER_SIZE (64 * 1024)
#define LASERWEB_BLURAY_MAX_TITLES 9999U
#define LASERWEB_BLURAY_MAX_DURATION_MS (24 * 60 * 60 * 1000)
#define LASERWEB_BLURAY_MAX_VIDEO_PACKET_SIZE (4 * 1024 * 1024)
#define LASERWEB_BLURAY_MAX_CODED_WIDTH 3840
#define LASERWEB_BLURAY_MAX_CODED_HEIGHT 2160
#define LASERWEB_BLURAY_CLOCK 90000U
#ifndef LASERWEB_BLURAY_LOG_LEVEL
#define LASERWEB_BLURAY_LOG_LEVEL AV_LOG_QUIET
#endif

/* Same-rate float conversion does not dither; keep libswresample hostless. */
uint32_t av_get_random_seed(void) { return UINT32_C(0x4c574250); }

enum laserweb_bluray_player_event {
  LASERWEB_BLURAY_EVENT_YIELD = 0,
  LASERWEB_BLURAY_EVENT_VIDEO = 1,
  LASERWEB_BLURAY_EVENT_AUDIO = 2,
  LASERWEB_BLURAY_EVENT_EOF = 3,
};

/* Error values 0..13 intentionally match the DVD player ABI. */
enum laserweb_bluray_player_error {
  LASERWEB_BLURAY_ERROR_NONE = 0,
  LASERWEB_BLURAY_ERROR_STATE = 1,
  LASERWEB_BLURAY_ERROR_ARGUMENT = 2,
  LASERWEB_BLURAY_ERROR_COMPONENT = 3,
  LASERWEB_BLURAY_ERROR_DEMUX_OPEN = 4,
  LASERWEB_BLURAY_ERROR_OPTION = 5,
  LASERWEB_BLURAY_ERROR_STREAM = 6,
  LASERWEB_BLURAY_ERROR_DECODER = 7,
  LASERWEB_BLURAY_ERROR_MEMORY = 8,
  LASERWEB_BLURAY_ERROR_DEMUX_READ = 9,
  LASERWEB_BLURAY_ERROR_DECODE_SEND = 10,
  LASERWEB_BLURAY_ERROR_DECODE_RECEIVE = 11,
  LASERWEB_BLURAY_ERROR_OUTPUT = 12,
  LASERWEB_BLURAY_ERROR_SEEK = 13,
  LASERWEB_BLURAY_ERROR_PROTECTED_OR_UNSUPPORTED = 14,
  LASERWEB_BLURAY_ERROR_UNSUPPORTED_CODEC = 15,
};

enum laserweb_bluray_drain_state {
  LASERWEB_BLURAY_DRAIN_NONE = 0,
  LASERWEB_BLURAY_DRAIN_AUDIO_SEND,
  LASERWEB_BLURAY_DRAIN_AUDIO_RECEIVE,
  LASERWEB_BLURAY_DRAIN_DONE,
};

enum laserweb_video_codec {
  LASERWEB_VIDEO_CODEC_NONE = 0,
  LASERWEB_VIDEO_CODEC_H264 = 1,
  LASERWEB_VIDEO_CODEC_HEVC = 2,
  LASERWEB_VIDEO_CODEC_VC1 = 3,
  LASERWEB_VIDEO_CODEC_MPEG2 = 4,
  LASERWEB_VIDEO_CODEC_MPEG1 = 5,
};

enum laserweb_video_random_access_kind {
  LASERWEB_VIDEO_RANDOM_ACCESS_NONE = 0,
  LASERWEB_VIDEO_RANDOM_ACCESS_IDR = 1,
  LASERWEB_VIDEO_RANDOM_ACCESS_H264_RECOVERY_POINT_ZERO = 2,
  LASERWEB_VIDEO_RANDOM_ACCESS_HEVC_CRA = 3,
  LASERWEB_VIDEO_RANDOM_ACCESS_HEVC_BLA = 4,
  LASERWEB_VIDEO_RANDOM_ACCESS_GENERIC_KEY = 5,
};

enum laserweb_video_pixel_format {
  LASERWEB_VIDEO_PIXEL_FORMAT_YUV420P8 = 0,
  LASERWEB_VIDEO_PIXEL_FORMAT_YUV420P10 = 1,
};

enum laserweb_audio_codec {
  LASERWEB_AUDIO_CODEC_NONE = 0,
  LASERWEB_AUDIO_CODEC_PCM = 1,
  LASERWEB_AUDIO_CODEC_AC3 = 2,
  LASERWEB_AUDIO_CODEC_EAC3 = 3,
  LASERWEB_AUDIO_CODEC_TRUEHD = 4,
  LASERWEB_AUDIO_CODEC_MP1 = 5,
  LASERWEB_AUDIO_CODEC_MP2 = 6,
  LASERWEB_AUDIO_CODEC_DTS = 7,
};

typedef struct laserweb_bluray_player_state {
  BLURAY *bluray;
  AVIOContext *avio;
  AVFormatContext *format;
  AVCodecContext *audio_decoder;
  AVPacket *packet;
  AVPacket *video_packet;
  AVFrame *frame;
  AVFrame *decoded_audio;
  SwrContext *audio_converter;
  AVChannelLayout audio_converter_layout;
  enum AVSampleFormat audio_converter_format;
  int audio_converter_sample_rate;
  uint8_t *video_parameter_sets;
  int video_parameter_sets_size;
  int video_stream;
  int audio_stream;
  int current_event;
  int opened;
  int error;
  int diagnostic_stage;
  int video_packets;
  int audio_frames;
  int title_count;
  int current_title;
  int duration_ms;
  int position_ms;
  int time_base_num;
  int time_base_den;
  int video_codec;
  int video_profile_space;
  int video_tier_flag;
  int video_profile_idc;
  int video_compatibility_byte;
  uint32_t video_compatibility_flags;
  uint8_t video_constraint_indicator_flags[6];
  int video_level_idc;
  int video_coded_width;
  int video_coded_height;
  int video_pixel_format;
  int video_bit_depth;
  int video_scan_mode;
  int video_field_order;
  int video_bdmv_format;
  int video_bdmv_rate;
  int video_bdmv_aspect;
  int video_dynamic_range_type;
  int video_color_space;
  int video_cr_flag;
  int video_hdr_plus_flag;
  int video_avg_frame_rate_num;
  int video_avg_frame_rate_den;
  int video_r_frame_rate_num;
  int video_r_frame_rate_den;
  int waiting_for_video_random_access;
  int allow_recovery_point;
  int prepend_parameter_sets_to_next_video;
  enum laserweb_video_random_access_kind video_packet_random_access_kind;
  enum laserweb_bluray_drain_state drain;
} laserweb_bluray_player_state;

static laserweb_bluray_player_state laserweb_player = {
    .video_stream = -1,
    .audio_stream = -1,
    .audio_converter_format = AV_SAMPLE_FMT_NONE,
};

/* Diagnostic switch (?protectedAttempt=1): libbluray reports encrypted
 * content only through its log ("Stream seems to be encrypted") and event
 * queue, both of which this build otherwise discards. Flag the message and
 * add 100 to the diagnostic stage on failure; no new export is needed. */
void bd_set_debug_handler(void (*handler)(const char *));
void bd_set_debug_mask(uint32_t mask);
static int laserweb_diag_encrypted;
static int laserweb_diag_skipped;
/* First distinct libbluray critical messages since open, newline-separated
 * (file:line: text). They name clips and positions, never payload. */
static char laserweb_diag_messages[2048];
static int laserweb_diag_messages_length;
static void laserweb_diag_remember(const char *message) {
  size_t length = strnlen(message, 200);
  if (length < 200 && strstr(laserweb_diag_messages, message) != NULL) {
    return;
  }
  if ((size_t)laserweb_diag_messages_length + length + 1 >=
      sizeof(laserweb_diag_messages)) {
    return;
  }
  memcpy(laserweb_diag_messages + laserweb_diag_messages_length, message,
         length);
  laserweb_diag_messages_length += (int)length;
  if (length == 0 || message[length - 1] != '\n') {
    laserweb_diag_messages[laserweb_diag_messages_length++] = '\n';
  }
  laserweb_diag_messages[laserweb_diag_messages_length] = '\0';
}
static void laserweb_diag_log(const char *message) {
  if (message == NULL) return;
  laserweb_diag_remember(message);
  if (strstr(message, "Stream seems to be encrypted") != NULL) {
    laserweb_diag_encrypted = 1;
  }
  if (strstr(message, "Skipping broken unit") != NULL) {
    laserweb_diag_skipped = 1;
  }
}

/* Structure-only counters over the bytes libbluray delivers on a protected
 * disc: per 6144-byte aligned unit, the copy-permission bits of its first
 * TP_extra_header and whether each 192-byte source packet's TS sync byte is
 * 0x47. No payload is kept. AACS leaves the first 16 bytes of each unit in
 * the clear and encrypts the rest. */
static int laserweb_diag_active;
static int laserweb_diag_stat[16];
static void laserweb_diag_scan(const uint8_t *buffer, int length,
                               uint64_t start) {
  int index;
  if (!laserweb_diag_active || buffer == NULL || length <= 0) return;
  if (laserweb_diag_stat[5] < INT_MAX - length) laserweb_diag_stat[5] += length;
  for (index = (int)((192 - (start + 4) % 192) % 192); index < length;
       index += 192) {
    uint64_t packet = (start + (uint64_t)index - 4) / 192;
    if (packet % 32 == 0) {
      if (buffer[index] == 0x47) laserweb_diag_stat[2]++;
    } else {
      laserweb_diag_stat[3]++;
      if (buffer[index] == 0x47) laserweb_diag_stat[4]++;
    }
  }
  for (index = (int)((6144 - start % 6144) % 6144); index < length;
       index += 6144) {
    laserweb_diag_stat[0]++;
    if (buffer[index] & 0xc0) laserweb_diag_stat[1]++;
  }
}

static int laserweb_fail(int error) {
  laserweb_player.error = error;
  if (laserweb_player.diagnostic_stage < 100) {
    if (laserweb_diag_encrypted) {
      laserweb_player.diagnostic_stage += 100;
    } else if (laserweb_diag_skipped) {
      laserweb_player.diagnostic_stage += 200;
    }
  }
  return -error;
}

static void laserweb_free_avio(AVIOContext **context) {
  if (context != NULL && *context != NULL) {
    av_freep(&(*context)->buffer);
  }
  avio_context_free(context);
}

static void laserweb_release(void) {
  if (laserweb_player.packet != NULL) av_packet_free(&laserweb_player.packet);
  if (laserweb_player.video_packet != NULL) {
    av_packet_free(&laserweb_player.video_packet);
  }
  if (laserweb_player.frame != NULL) av_frame_free(&laserweb_player.frame);
  if (laserweb_player.decoded_audio != NULL) {
    av_frame_free(&laserweb_player.decoded_audio);
  }
  swr_free(&laserweb_player.audio_converter);
  av_channel_layout_uninit(&laserweb_player.audio_converter_layout);
  laserweb_player.audio_converter_format = AV_SAMPLE_FMT_NONE;
  laserweb_player.audio_converter_sample_rate = 0;
  avcodec_free_context(&laserweb_player.audio_decoder);
  if (laserweb_player.format != NULL) {
    avformat_close_input(&laserweb_player.format);
  }
  laserweb_free_avio(&laserweb_player.avio);
  if (laserweb_player.bluray != NULL) bd_close(laserweb_player.bluray);
  laserweb_player.bluray = NULL;
  av_freep(&laserweb_player.video_parameter_sets);
  laserweb_player.video_parameter_sets_size = 0;
  laserweb_player.video_stream = -1;
  laserweb_player.audio_stream = -1;
  laserweb_player.current_event = LASERWEB_BLURAY_EVENT_YIELD;
  laserweb_player.opened = 0;
  laserweb_player.title_count = 0;
  laserweb_player.current_title = 0;
  laserweb_player.duration_ms = 0;
  laserweb_player.position_ms = 0;
  laserweb_player.time_base_num = 0;
  laserweb_player.time_base_den = 0;
  laserweb_player.video_codec = LASERWEB_VIDEO_CODEC_NONE;
  laserweb_player.video_profile_space = 0;
  laserweb_player.video_tier_flag = 0;
  laserweb_player.video_profile_idc = 0;
  laserweb_player.video_compatibility_byte = 0;
  laserweb_player.video_compatibility_flags = 0;
  memset(laserweb_player.video_constraint_indicator_flags, 0,
         sizeof(laserweb_player.video_constraint_indicator_flags));
  laserweb_player.video_level_idc = 0;
  laserweb_player.video_coded_width = 0;
  laserweb_player.video_coded_height = 0;
  laserweb_player.video_pixel_format = -1;
  laserweb_player.video_bit_depth = 0;
  laserweb_player.video_scan_mode = LASERWEB_H264_SCAN_UNKNOWN;
  laserweb_player.video_field_order = AV_FIELD_UNKNOWN;
  laserweb_player.video_bdmv_format = 0;
  laserweb_player.video_bdmv_rate = 0;
  laserweb_player.video_bdmv_aspect = 0;
  laserweb_player.video_dynamic_range_type = 0;
  laserweb_player.video_color_space = 0;
  laserweb_player.video_cr_flag = 0;
  laserweb_player.video_hdr_plus_flag = 0;
  laserweb_player.video_avg_frame_rate_num = 0;
  laserweb_player.video_avg_frame_rate_den = 0;
  laserweb_player.video_r_frame_rate_num = 0;
  laserweb_player.video_r_frame_rate_den = 0;
  laserweb_player.waiting_for_video_random_access = 1;
  laserweb_player.allow_recovery_point = 0;
  laserweb_player.prepend_parameter_sets_to_next_video = 0;
  laserweb_player.video_packet_random_access_kind =
      LASERWEB_VIDEO_RANDOM_ACCESS_NONE;
  laserweb_player.drain = LASERWEB_BLURAY_DRAIN_NONE;
}

static int laserweb_bluray_read_packet(void *opaque, uint8_t *buffer,
                                       int buffer_size) {
  BLURAY *bluray = opaque;
  int result;

  if (bluray == NULL || buffer == NULL || buffer_size <= 0) {
    return AVERROR(EINVAL);
  }
  int attempt;
  uint64_t start = bd_tell(bluray);
  if (laserweb_diag_stat[11] == 0) laserweb_diag_stat[15] = (int)(start / 6144);
  laserweb_diag_stat[11]++;
  result = bd_read(bluray, buffer, buffer_size);
  /* Diagnostic: libbluray returns 0 bytes after dropping a unit that
   * fails its check ("Skipping broken unit"), which this callback would
   * report as end of stream. Keep reading (bounded) so libbluray's own
   * encrypted-stream check, which needs 11 consecutive such units, can
   * finish and report. Nothing is decrypted. */
  for (attempt = 0; result == 0 && laserweb_diag_skipped && attempt < 32;
       attempt++) {
    start = bd_tell(bluray);
    result = bd_read(bluray, buffer, buffer_size);
  }
  if (result > 0) {
    laserweb_diag_scan(buffer, result, start);
    return result;
  }
  if (result == 0) laserweb_diag_stat[12]++;
  if (result < 0) laserweb_diag_stat[13]++;
  if (result == 0) return AVERROR_EOF;
  return AVERROR(EIO);
}

static int64_t laserweb_bluray_seek_bytes(void *opaque, int64_t offset,
                                          int whence) {
  BLURAY *bluray = opaque;
  uint64_t size;
  uint64_t current;
  uint64_t target;
  int64_t result;
  int mode = whence & ~AVSEEK_FORCE;

  if (bluray == NULL) return AVERROR(EINVAL);
  size = bd_get_title_size(bluray);
  if (mode == AVSEEK_SIZE) {
    return size <= INT64_MAX ? (int64_t)size : AVERROR(EOVERFLOW);
  }
  current = bd_tell(bluray);
  if (mode == SEEK_SET) {
    if (offset < 0) return AVERROR(EINVAL);
    target = (uint64_t)offset;
  } else if (mode == SEEK_CUR) {
    if (offset < 0 && (uint64_t)(-(offset + 1)) + 1 > current) {
      return AVERROR(EINVAL);
    }
    if (offset > 0 && (uint64_t)offset > UINT64_MAX - current) {
      return AVERROR(EOVERFLOW);
    }
    target = offset < 0 ? current - ((uint64_t)(-(offset + 1)) + 1)
                        : current + (uint64_t)offset;
  } else if (mode == SEEK_END) {
    if (offset > 0 || (offset < 0 && (uint64_t)(-(offset + 1)) + 1 > size)) {
      return AVERROR(EINVAL);
    }
    target = offset < 0 ? size - ((uint64_t)(-(offset + 1)) + 1) : size;
  } else {
    return AVERROR(EINVAL);
  }
  if (target >= size || target > INT64_MAX) return AVERROR(EINVAL);
  result = bd_seek(bluray, target);
  return result >= 0 ? result : AVERROR(EIO);
}

static int laserweb_find_start_code(const uint8_t *data, int size, int offset,
                                    int *start, int *payload) {
  int index;

  if (data == NULL || start == NULL || payload == NULL || size < 4 ||
      offset < 0 || offset >= size) {
    return 0;
  }
  for (index = offset; index + 3 < size; index++) {
    if (data[index] != 0 || data[index + 1] != 0) continue;
    if (data[index + 2] == 1) {
      *start = index;
      *payload = index + 3;
      return *payload < size;
    }
    if (index + 4 < size && data[index + 2] == 0 && data[index + 3] == 1) {
      *start = index;
      *payload = index + 4;
      return *payload < size;
    }
  }
  return 0;
}

static int laserweb_next_nal(const uint8_t *data, int size, int *cursor,
                             int *nal_start, int *nal_end) {
  int prefix_start;
  int payload;
  int next_prefix;
  int next_payload;

  if (cursor == NULL || nal_start == NULL || nal_end == NULL ||
      !laserweb_find_start_code(data, size, *cursor, &prefix_start, &payload)) {
    return 0;
  }
  if (laserweb_find_start_code(data, size, payload + 1, &next_prefix,
                               &next_payload)) {
    (void)next_payload;
    *nal_end = next_prefix;
    *cursor = next_prefix;
  } else {
    *nal_end = size;
    *cursor = size;
  }
  while (*nal_end > payload && data[*nal_end - 1] == 0) (*nal_end)--;
  if (*nal_end <= payload) return 0;
  *nal_start = payload;
  return 1;
}

static int laserweb_copy_h264_parameter_sets(const uint8_t *data, int size) {
  const uint8_t *sps = NULL;
  const uint8_t *pps = NULL;
  int sps_size = 0;
  int pps_size = 0;
  int cursor = 0;
  int nal_start;
  int nal_end;
  laserweb_h264_sps_info sps_info = {0};
  uint8_t *output;

  while (laserweb_next_nal(data, size, &cursor, &nal_start, &nal_end)) {
    int type = data[nal_start] & 0x1f;
    if (type == 7 && sps == NULL) {
      sps = data + nal_start;
      sps_size = nal_end - nal_start;
    } else if (type == 8 && pps == NULL) {
      pps = data + nal_start;
      pps_size = nal_end - nal_start;
    }
    if (sps != NULL && pps != NULL) break;
  }
  if (sps == NULL || pps == NULL || sps_size < 4 || pps_size < 2 ||
      sps_size > LASERWEB_BLURAY_MAX_VIDEO_PACKET_SIZE - pps_size - 8 ||
      !laserweb_parse_h264_sps(sps, sps_size, &sps_info)) {
    return 0;
  }
  output = av_malloc((size_t)sps_size + (size_t)pps_size + 8U);
  if (output == NULL) return -1;
  memcpy(output, "\0\0\0\1", 4);
  memcpy(output + 4, sps, (size_t)sps_size);
  memcpy(output + 4 + sps_size, "\0\0\0\1", 4);
  memcpy(output + 8 + sps_size, pps, (size_t)pps_size);

  laserweb_player.video_profile_idc = sps_info.profile_idc;
  laserweb_player.video_compatibility_byte = sps_info.compatibility_byte;
  laserweb_player.video_codec = LASERWEB_VIDEO_CODEC_H264;
  laserweb_player.video_profile_space = 0;
  laserweb_player.video_tier_flag = 0;
  laserweb_player.video_compatibility_flags = sps_info.compatibility_byte;
  memset(laserweb_player.video_constraint_indicator_flags, 0,
         sizeof(laserweb_player.video_constraint_indicator_flags));
  laserweb_player.video_level_idc = sps_info.level_idc;
  laserweb_player.video_coded_width = sps_info.width;
  laserweb_player.video_coded_height = sps_info.height;
  laserweb_player.video_pixel_format =
      LASERWEB_VIDEO_PIXEL_FORMAT_YUV420P8;
  laserweb_player.video_bit_depth = sps_info.bit_depth;
  laserweb_player.video_scan_mode = sps_info.scan_mode;
  laserweb_player.video_field_order =
      sps_info.scan_mode == LASERWEB_H264_SCAN_FRAME_ONLY
          ? AV_FIELD_PROGRESSIVE
          : AV_FIELD_UNKNOWN;
  laserweb_player.video_parameter_sets = output;
  laserweb_player.video_parameter_sets_size = sps_size + pps_size + 8;
  return 1;
}

static int laserweb_copy_hevc_parameter_sets(const uint8_t *data, int size) {
  const uint8_t *sets[3] = {NULL, NULL, NULL};
  int set_sizes[3] = {0, 0, 0};
  int cursor = 0;
  int nal_start;
  int nal_end;
  int total_size = 0;
  int index;
  uint8_t *output;
  uint8_t *destination;
  laserweb_hevc_sps_info sps_info = {0};

  while (laserweb_next_nal(data, size, &cursor, &nal_start, &nal_end)) {
    int type;
    int slot;
    if (nal_end - nal_start < 2 || (data[nal_start] & 0x80) != 0 ||
        (((data[nal_start] & 1) << 5) | (data[nal_start + 1] >> 3)) != 0 ||
        (data[nal_start + 1] & 7) == 0) {
      return 0;
    }
    type = (data[nal_start] >> 1) & 0x3f;
    slot = type == 32 ? 0 : type == 33 ? 1 : type == 34 ? 2 : -1;
    if (slot >= 0 && sets[slot] == NULL) {
      sets[slot] = data + nal_start;
      set_sizes[slot] = nal_end - nal_start;
    }
    if (sets[0] != NULL && sets[1] != NULL && sets[2] != NULL) break;
  }
  if (sets[0] == NULL || sets[1] == NULL || sets[2] == NULL ||
      !laserweb_validate_hevc_uhd_parameter_sets(
          sets[0], set_sizes[0], sets[1], set_sizes[1], &sps_info) ||
      sps_info.chroma_format_idc != 1 ||
      (sps_info.bit_depth != 8 && sps_info.bit_depth != 10)) {
    return 0;
  }
  for (index = 0; index < 3; index++) {
    if (set_sizes[index] <= 0 ||
        total_size > LASERWEB_BLURAY_MAX_VIDEO_PACKET_SIZE -
                         set_sizes[index] - 4) {
      return 0;
    }
    total_size += set_sizes[index] + 4;
  }
  output = av_malloc((size_t)total_size);
  if (output == NULL) return -1;
  destination = output;
  for (index = 0; index < 3; index++) {
    memcpy(destination, "\0\0\0\1", 4);
    destination += 4;
    memcpy(destination, sets[index], (size_t)set_sizes[index]);
    destination += set_sizes[index];
  }

  laserweb_player.video_codec = LASERWEB_VIDEO_CODEC_HEVC;
  laserweb_player.video_profile_space = sps_info.profile_space;
  laserweb_player.video_tier_flag = sps_info.tier_flag;
  laserweb_player.video_profile_idc = sps_info.profile_idc;
  laserweb_player.video_compatibility_byte = 0;
  laserweb_player.video_compatibility_flags = sps_info.compatibility_flags;
  memcpy(laserweb_player.video_constraint_indicator_flags,
         sps_info.constraint_indicator_flags,
         sizeof(laserweb_player.video_constraint_indicator_flags));
  laserweb_player.video_level_idc = sps_info.level_idc;
  laserweb_player.video_coded_width = sps_info.width;
  laserweb_player.video_coded_height = sps_info.height;
  laserweb_player.video_pixel_format =
      sps_info.bit_depth == 10 ? LASERWEB_VIDEO_PIXEL_FORMAT_YUV420P10
                               : LASERWEB_VIDEO_PIXEL_FORMAT_YUV420P8;
  laserweb_player.video_bit_depth = sps_info.bit_depth;
  laserweb_player.video_scan_mode = LASERWEB_H264_SCAN_FRAME_ONLY;
  laserweb_player.video_field_order = AV_FIELD_PROGRESSIVE;
  laserweb_player.video_parameter_sets = output;
  laserweb_player.video_parameter_sets_size = total_size;
  return 1;
}

typedef struct laserweb_h264_packet_shape {
  int idr;
  int recovery_point_zero;
  int parameter_sets_before_vcl;
} laserweb_h264_packet_shape;

/*
 * Return the next RBSP byte from one complete NAL unit. Offset starts after
 * the one-byte NAL header. Reject a malformed emulation-prevention sequence
 * instead of treating arbitrary bytes as a recovery point.
 */
static int laserweb_h264_next_sei_rbsp_byte(const uint8_t *nal, int size,
                                            int *offset, uint8_t *value) {
  while (*offset < size) {
    int index = (*offset)++;
    uint8_t byte = nal[index];
    if (index >= 3 && byte == 3 && nal[index - 1] == 0 &&
        nal[index - 2] == 0) {
      if (index + 1 >= size || nal[index + 1] > 3) return -1;
      continue;
    }
    *value = byte;
    return 1;
  }
  return 0;
}

static int laserweb_h264_recovery_point_zero(const uint8_t *nal, int size) {
  int offset = 1;
  int found = 0;

  if (nal == NULL || size < 2 || (nal[0] & 0x1f) != 6) return 0;
  while (offset < size) {
    unsigned payload_type = 0;
    unsigned payload_size = 0;
    unsigned index;
    uint8_t byte;
    int result;

    result = laserweb_h264_next_sei_rbsp_byte(nal, size, &offset, &byte);
    if (result <= 0) return 0;
    if (byte == 0x80 && offset == size) return found;
    for (;;) {
      if (payload_type > UINT_MAX - byte) return 0;
      payload_type += byte;
      if (byte != 0xff) break;
      result = laserweb_h264_next_sei_rbsp_byte(nal, size, &offset, &byte);
      if (result <= 0) return 0;
    }
    do {
      result = laserweb_h264_next_sei_rbsp_byte(nal, size, &offset, &byte);
      if (result <= 0 || payload_size > UINT_MAX - byte) return 0;
      payload_size += byte;
    } while (byte == 0xff);

    for (index = 0; index < payload_size; index++) {
      result = laserweb_h264_next_sei_rbsp_byte(nal, size, &offset, &byte);
      if (result <= 0) return 0;
      /*
       * For recovery_frame_cnt ue(v)=0, the five syntax bits fit in one byte;
       * the remaining bits are the required one bit and zero alignment bits.
       */
      if (index == 0 && payload_type == 6 && payload_size == 1 &&
          (byte & 0x80) != 0 && (byte & 0x07) == 0x04) {
        found = 1;
      }
    }
  }
  return 0;
}

static laserweb_h264_packet_shape laserweb_h264_shape(const uint8_t *data,
                                                       int size) {
  laserweb_h264_packet_shape shape = {0};
  int cursor = 0;
  int nal_start;
  int nal_end;
  int saw_sps = 0;
  int saw_pps = 0;
  int reached_vcl = 0;

  while (laserweb_next_nal(data, size, &cursor, &nal_start, &nal_end)) {
    int type = data[nal_start] & 0x1f;
    if (!reached_vcl && type == 7) saw_sps = 1;
    if (!reached_vcl && type == 8) saw_pps = 1;
    if (!reached_vcl && type == 6 &&
        laserweb_h264_recovery_point_zero(data + nal_start,
                                          nal_end - nal_start)) {
      shape.recovery_point_zero = 1;
    }
    if (type >= 1 && type <= 5) reached_vcl = 1;
    if (type == 5) shape.idr = 1;
  }
  shape.parameter_sets_before_vcl = saw_sps && saw_pps;
  return shape;
}

typedef struct laserweb_hevc_packet_shape {
  int valid;
  int parameter_sets_before_vcl;
  enum laserweb_video_random_access_kind random_access_kind;
} laserweb_hevc_packet_shape;

static laserweb_hevc_packet_shape laserweb_hevc_shape(const uint8_t *data,
                                                       int size) {
  laserweb_hevc_packet_shape shape = {
      .valid = 1,
      .random_access_kind = LASERWEB_VIDEO_RANDOM_ACCESS_NONE,
  };
  int cursor = 0;
  int nal_start;
  int nal_end;
  int saw_vps = 0;
  int saw_sps = 0;
  int saw_pps = 0;
  int reached_vcl = 0;

  while (laserweb_next_nal(data, size, &cursor, &nal_start, &nal_end)) {
    int type;
    if (nal_end - nal_start < 2 || (data[nal_start] & 0x80) != 0 ||
        (((data[nal_start] & 1) << 5) | (data[nal_start + 1] >> 3)) != 0 ||
        (data[nal_start + 1] & 7) == 0) {
      shape.valid = 0;
      return shape;
    }
    type = (data[nal_start] >> 1) & 0x3f;
    if (!reached_vcl && type == 32) saw_vps = 1;
    if (!reached_vcl && type == 33) saw_sps = 1;
    if (!reached_vcl && type == 34) saw_pps = 1;
    if (type <= 31) reached_vcl = 1;
    if (type == 19 || type == 20) {
      shape.random_access_kind = LASERWEB_VIDEO_RANDOM_ACCESS_IDR;
    } else if (type == 21 && shape.random_access_kind !=
                                  LASERWEB_VIDEO_RANDOM_ACCESS_IDR) {
      shape.random_access_kind = LASERWEB_VIDEO_RANDOM_ACCESS_HEVC_CRA;
    } else if (type >= 16 && type <= 18 &&
               shape.random_access_kind == LASERWEB_VIDEO_RANDOM_ACCESS_NONE) {
      shape.random_access_kind = LASERWEB_VIDEO_RANDOM_ACCESS_HEVC_BLA;
    }
  }
  if (!reached_vcl) shape.valid = 0;
  shape.parameter_sets_before_vcl = saw_vps && saw_sps && saw_pps;
  return shape;
}

typedef struct laserweb_bdmv_video_metadata {
  int codec;
  int format;
  int rate;
  int aspect;
  int dynamic_range_type;
  int color_space;
  int cr_flag;
  int hdr_plus_flag;
} laserweb_bdmv_video_metadata;

static int laserweb_bdmv_video_codec_supported(int codec) {
  return codec == BLURAY_STREAM_TYPE_VIDEO_MPEG1 ||
         codec == BLURAY_STREAM_TYPE_VIDEO_MPEG2 ||
         codec == BLURAY_STREAM_TYPE_VIDEO_H264 ||
         codec == BLURAY_STREAM_TYPE_VIDEO_HEVC ||
         codec == BLURAY_STREAM_TYPE_VIDEO_VC1;
}

static int laserweb_bdmv_audio_codec_supported(int codec) {
  switch (codec) {
    case BLURAY_STREAM_TYPE_AUDIO_MPEG1:
    case BLURAY_STREAM_TYPE_AUDIO_MPEG2:
    case BLURAY_STREAM_TYPE_AUDIO_LPCM:
    case BLURAY_STREAM_TYPE_AUDIO_AC3:
    case BLURAY_STREAM_TYPE_AUDIO_DTS:
    case BLURAY_STREAM_TYPE_AUDIO_TRUHD:
    case BLURAY_STREAM_TYPE_AUDIO_AC3PLUS:
    case BLURAY_STREAM_TYPE_AUDIO_DTSHD:
    case BLURAY_STREAM_TYPE_AUDIO_DTSHD_MASTER:
    case BLURAY_STREAM_TYPE_AUDIO_AC3PLUS_SECONDARY:
    case BLURAY_STREAM_TYPE_AUDIO_DTSHD_SECONDARY:
      return 1;
    default:
      return 0;
  }
}

static int laserweb_title_has_supported_streams(
    const BLURAY_TITLE_INFO *info, laserweb_bdmv_video_metadata *metadata) {
  uint32_t clip_index;
  laserweb_bdmv_video_metadata selected = {0};

  if (info == NULL || metadata == NULL || info->clip_count == 0 ||
      info->clips == NULL) {
    return 0;
  }
  for (clip_index = 0; clip_index < info->clip_count; clip_index++) {
    const BLURAY_CLIP_INFO *clip = &info->clips[clip_index];
    const BLURAY_STREAM_INFO *video = NULL;
    int has_audio = 0;
    unsigned index;

    if (clip->still_mode != BLURAY_STILL_NONE ||
        clip->video_stream_count == 0 || clip->audio_stream_count == 0 ||
        clip->video_streams == NULL || clip->audio_streams == NULL) {
      return 0;
    }
    for (index = 0; index < clip->video_stream_count; index++) {
      if (laserweb_bdmv_video_codec_supported(
              clip->video_streams[index].coding_type)) {
        if (video == NULL) {
          video = &clip->video_streams[index];
        } else if (video->coding_type !=
                       clip->video_streams[index].coding_type ||
                   video->format != clip->video_streams[index].format ||
                   video->rate != clip->video_streams[index].rate ||
                   video->aspect != clip->video_streams[index].aspect ||
                   video->dynamic_range_type !=
                       clip->video_streams[index].dynamic_range_type ||
                   video->color_space != clip->video_streams[index].color_space ||
                   video->cr_flag != clip->video_streams[index].cr_flag ||
                   video->hdr_plus_flag !=
                       clip->video_streams[index].hdr_plus_flag) {
          return 0;
        }
      }
    }
    for (index = 0; index < clip->audio_stream_count; index++) {
      if (laserweb_bdmv_audio_codec_supported(
              clip->audio_streams[index].coding_type)) {
        has_audio = 1;
        break;
      }
    }
    if (video == NULL || !has_audio ||
        (!laserweb_bdmv_descriptor_is_supported(
            video->coding_type, video->format, video->rate, video->aspect) &&
         !(video->coding_type == BLURAY_STREAM_TYPE_VIDEO_HEVC &&
           video->rate == 0 && laserweb_bdmv_descriptor_is_ultra_hd(
               video->format, BLURAY_VIDEO_RATE_24, video->aspect))) ||
        (video->coding_type == BLURAY_STREAM_TYPE_VIDEO_HEVC &&
         video->dynamic_range_type == BLURAY_DYNAMIC_RANGE_DOLBY_VISION)) {
      return 0;
    }
    if (clip_index == 0) {
      selected.codec = video->coding_type;
      selected.format = video->format;
      selected.rate = video->rate;
      selected.aspect = video->aspect;
      selected.dynamic_range_type = video->dynamic_range_type;
      selected.color_space = video->color_space;
      selected.cr_flag = video->cr_flag;
      selected.hdr_plus_flag = video->hdr_plus_flag;
    } else if (selected.codec != video->coding_type ||
               selected.format != video->format ||
               selected.rate != video->rate ||
               selected.aspect != video->aspect ||
               selected.dynamic_range_type != video->dynamic_range_type ||
               selected.color_space != video->color_space ||
               selected.cr_flag != video->cr_flag ||
               selected.hdr_plus_flag != video->hdr_plus_flag) {
      return 0;
    }
  }
  *metadata = selected;
  return 1;
}

static int laserweb_open_audio_decoder(void) {
  const AVCodec *decoder;
  AVCodecParameters *parameters;
  unsigned index;

  for (index = 0; index < laserweb_player.format->nb_streams; index++) {
    parameters = laserweb_player.format->streams[index]->codecpar;
    if (parameters != NULL && parameters->codec_type == AVMEDIA_TYPE_AUDIO &&
        (parameters->codec_id == AV_CODEC_ID_PCM_BLURAY ||
         parameters->codec_id == AV_CODEC_ID_AC3 ||
         parameters->codec_id == AV_CODEC_ID_EAC3 ||
         parameters->codec_id == AV_CODEC_ID_TRUEHD ||
         parameters->codec_id == AV_CODEC_ID_MP1 ||
         parameters->codec_id == AV_CODEC_ID_MP2 ||
         parameters->codec_id == AV_CODEC_ID_DTS)) {
      break;
    }
  }
  if (index == laserweb_player.format->nb_streams || index > INT_MAX) {
    return LASERWEB_BLURAY_ERROR_STREAM;
  }
  parameters = laserweb_player.format->streams[index]->codecpar;
  decoder = avcodec_find_decoder(parameters->codec_id);
  if (decoder == NULL || decoder->id != parameters->codec_id ||
      decoder->type != AVMEDIA_TYPE_AUDIO) {
    return LASERWEB_BLURAY_ERROR_COMPONENT;
  }
  laserweb_player.audio_decoder = avcodec_alloc_context3(decoder);
  if (laserweb_player.audio_decoder == NULL) {
    return LASERWEB_BLURAY_ERROR_MEMORY;
  }
  if (avcodec_parameters_to_context(laserweb_player.audio_decoder,
                                    parameters) < 0) {
    return LASERWEB_BLURAY_ERROR_DECODER;
  }
  laserweb_player.audio_decoder->thread_count = 1;
  if (avcodec_open2(laserweb_player.audio_decoder, decoder, NULL) < 0) {
    return LASERWEB_BLURAY_ERROR_DECODER;
  }
  laserweb_player.audio_stream = (int)index;
  return LASERWEB_BLURAY_ERROR_NONE;
}

static enum AVCodecID laserweb_video_codec_id(int codec) {
  switch (codec) {
    case LASERWEB_VIDEO_CODEC_H264: return AV_CODEC_ID_H264;
    case LASERWEB_VIDEO_CODEC_HEVC: return AV_CODEC_ID_HEVC;
    case LASERWEB_VIDEO_CODEC_VC1: return AV_CODEC_ID_VC1;
    case LASERWEB_VIDEO_CODEC_MPEG2: return AV_CODEC_ID_MPEG2VIDEO;
    case LASERWEB_VIDEO_CODEC_MPEG1: return AV_CODEC_ID_MPEG1VIDEO;
    default: return AV_CODEC_ID_NONE;
  }
}

static int laserweb_video_bdmv_codec(int codec) {
  switch (codec) {
    case LASERWEB_VIDEO_CODEC_H264: return BLURAY_STREAM_TYPE_VIDEO_H264;
    case LASERWEB_VIDEO_CODEC_HEVC: return BLURAY_STREAM_TYPE_VIDEO_HEVC;
    case LASERWEB_VIDEO_CODEC_VC1: return BLURAY_STREAM_TYPE_VIDEO_VC1;
    case LASERWEB_VIDEO_CODEC_MPEG2: return BLURAY_STREAM_TYPE_VIDEO_MPEG2;
    case LASERWEB_VIDEO_CODEC_MPEG1: return BLURAY_STREAM_TYPE_VIDEO_MPEG1;
    default: return 0;
  }
}

static int laserweb_copy_video_extradata(const uint8_t *data, int size) {
  uint8_t *copy;
  if (data == NULL || size <= 0 ||
      size > LASERWEB_BLURAY_MAX_VIDEO_PACKET_SIZE) {
    return 0;
  }
  copy = av_mallocz((size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
  if (copy == NULL) return -1;
  memcpy(copy, data, (size_t)size);
  av_freep(&laserweb_player.video_parameter_sets);
  laserweb_player.video_parameter_sets = copy;
  laserweb_player.video_parameter_sets_size = size;
  return 1;
}

static int laserweb_open_video_stream(void) {
  AVCodecParameters *parameters;
  AVStream *stream;
  enum AVCodecID expected_codec;
  int bdmv_codec;
  int index;
  int parameter_result;

  index = av_find_best_stream(laserweb_player.format, AVMEDIA_TYPE_VIDEO, -1,
                              -1, NULL, 0);
  if (index < 0) return LASERWEB_BLURAY_ERROR_STREAM;
  parameters = laserweb_player.format->streams[index]->codecpar;
  expected_codec = laserweb_video_codec_id(laserweb_player.video_codec);
  if (parameters == NULL || expected_codec == AV_CODEC_ID_NONE ||
      parameters->codec_id != expected_codec) {
    return LASERWEB_BLURAY_ERROR_UNSUPPORTED_CODEC;
  }
  if (parameters->width <= 0 || parameters->height <= 0 ||
      parameters->width > LASERWEB_BLURAY_MAX_CODED_WIDTH ||
      parameters->height > LASERWEB_BLURAY_MAX_CODED_HEIGHT) {
    return LASERWEB_BLURAY_ERROR_UNSUPPORTED_CODEC;
  }
  if (parameters->field_order < AV_FIELD_UNKNOWN ||
      parameters->field_order > AV_FIELD_BT) {
    return LASERWEB_BLURAY_ERROR_UNSUPPORTED_CODEC;
  }
  if (expected_codec == AV_CODEC_ID_H264) {
    if (parameters->extradata == NULL || parameters->extradata_size <= 0 ||
        parameters->extradata_size > LASERWEB_BLURAY_MAX_VIDEO_PACKET_SIZE) {
      return LASERWEB_BLURAY_ERROR_STREAM;
    }
    /*
     * A parser-only FFmpeg build intentionally has no H.264 decoder, so
     * codecpar.format may remain AV_PIX_FMT_NONE. Validate the authoritative
     * chroma/depth/scan syntax in the SPS while rejecting a contradictory
     * parser value when one is available.
     */
    if (parameters->format != AV_PIX_FMT_NONE &&
        parameters->format != AV_PIX_FMT_YUV420P) {
      return LASERWEB_BLURAY_ERROR_UNSUPPORTED_CODEC;
    }
    parameter_result = laserweb_copy_h264_parameter_sets(
        parameters->extradata, parameters->extradata_size);
  } else if (expected_codec == AV_CODEC_ID_HEVC) {
    if (parameters->extradata == NULL || parameters->extradata_size <= 0 ||
        parameters->extradata_size > LASERWEB_BLURAY_MAX_VIDEO_PACKET_SIZE) {
      return LASERWEB_BLURAY_ERROR_STREAM;
    }
    if (parameters->format != AV_PIX_FMT_NONE &&
        parameters->format != AV_PIX_FMT_YUV420P &&
        parameters->format != AV_PIX_FMT_YUV420P10LE) {
      return LASERWEB_BLURAY_ERROR_UNSUPPORTED_CODEC;
    }
    parameter_result = laserweb_copy_hevc_parameter_sets(
        parameters->extradata, parameters->extradata_size);
    if (parameter_result > 0 && parameters->format != AV_PIX_FMT_NONE &&
        ((parameters->format == AV_PIX_FMT_YUV420P10LE) !=
         (laserweb_player.video_bit_depth == 10))) {
      return LASERWEB_BLURAY_ERROR_STREAM;
    }
  } else {
    if (parameters->format != AV_PIX_FMT_NONE &&
        parameters->format != AV_PIX_FMT_YUV420P) {
      return LASERWEB_BLURAY_ERROR_UNSUPPORTED_CODEC;
    }
    parameter_result = laserweb_copy_video_extradata(
        parameters->extradata, parameters->extradata_size);
    laserweb_player.video_profile_idc =
        parameters->profile == AV_PROFILE_UNKNOWN ? 0 : parameters->profile;
    laserweb_player.video_level_idc = parameters->level > 0 ? parameters->level : 0;
    laserweb_player.video_coded_width = parameters->width;
    laserweb_player.video_coded_height = parameters->height;
    laserweb_player.video_pixel_format =
        LASERWEB_VIDEO_PIXEL_FORMAT_YUV420P8;
    laserweb_player.video_bit_depth = 8;
    laserweb_player.video_scan_mode =
        laserweb_bdmv_is_interlaced(laserweb_player.video_bdmv_format)
            ? LASERWEB_H264_SCAN_FIELD_OR_FRAME
            : LASERWEB_H264_SCAN_FRAME_ONLY;
  }
  if (parameter_result < 0) return LASERWEB_BLURAY_ERROR_MEMORY;
  if ((expected_codec == AV_CODEC_ID_H264 || expected_codec == AV_CODEC_ID_HEVC) &&
      parameter_result == 0) return LASERWEB_BLURAY_ERROR_STREAM;
  if ((expected_codec == AV_CODEC_ID_H264 || expected_codec == AV_CODEC_ID_HEVC) &&
      parameters->profile != AV_PROFILE_UNKNOWN &&
      parameters->profile != laserweb_player.video_profile_idc) {
    return LASERWEB_BLURAY_ERROR_STREAM;
  }
  if ((expected_codec == AV_CODEC_ID_H264 || expected_codec == AV_CODEC_ID_HEVC) &&
      parameters->level > 0 &&
      parameters->level != laserweb_player.video_level_idc) {
    return LASERWEB_BLURAY_ERROR_STREAM;
  }
  if (parameters->width != laserweb_player.video_coded_width ||
      parameters->height != laserweb_player.video_coded_height ||
      (expected_codec == AV_CODEC_ID_H264 &&
       laserweb_player.video_bit_depth != 8) ||
      (expected_codec == AV_CODEC_ID_HEVC &&
       (laserweb_player.video_profile_idc != AV_PROFILE_HEVC_MAIN_10 ||
        laserweb_player.video_bit_depth != 10)) ||
      ((expected_codec == AV_CODEC_ID_VC1 ||
        expected_codec == AV_CODEC_ID_MPEG2VIDEO ||
        expected_codec == AV_CODEC_ID_MPEG1VIDEO) &&
       laserweb_player.video_bit_depth != 8)) {
    return LASERWEB_BLURAY_ERROR_STREAM;
  }
  bdmv_codec = laserweb_video_bdmv_codec(laserweb_player.video_codec);
  stream = laserweb_player.format->streams[index];
  if (bdmv_codec == BLURAY_STREAM_TYPE_VIDEO_HEVC &&
      laserweb_player.video_bdmv_rate == 0) {
    laserweb_player.video_bdmv_rate = laserweb_bdmv_infer_hevc_rate(
        laserweb_player.video_bdmv_format, laserweb_player.video_bdmv_aspect,
        stream->avg_frame_rate.num, stream->avg_frame_rate.den,
        stream->r_frame_rate.num, stream->r_frame_rate.den);
    if (laserweb_player.video_bdmv_rate == 0) {
      return LASERWEB_BLURAY_ERROR_STREAM;
    }
  }
  if (!laserweb_bdmv_descriptor_is_supported(
          bdmv_codec, laserweb_player.video_bdmv_format,
          laserweb_player.video_bdmv_rate,
          laserweb_player.video_bdmv_aspect) ||
      !laserweb_bdmv_dimensions_match(bdmv_codec,
                                      laserweb_player.video_bdmv_format,
                                      laserweb_player.video_coded_width,
                                      laserweb_player.video_coded_height) ||
      !laserweb_bdmv_scan_matches(laserweb_player.video_bdmv_format,
                                  laserweb_player.video_scan_mode)) {
    return LASERWEB_BLURAY_ERROR_STREAM;
  }
  if ((!laserweb_bdmv_is_interlaced(laserweb_player.video_bdmv_format) &&
       parameters->field_order > AV_FIELD_PROGRESSIVE) ||
      (laserweb_bdmv_is_interlaced(laserweb_player.video_bdmv_format) &&
       parameters->field_order == AV_FIELD_PROGRESSIVE)) {
    return LASERWEB_BLURAY_ERROR_STREAM;
  }
  if (parameters->field_order != AV_FIELD_UNKNOWN) {
    laserweb_player.video_field_order = parameters->field_order;
  }
  laserweb_player.video_stream = index;
  stream = laserweb_player.format->streams[index];
  if (stream->avg_frame_rate.num > 0 && stream->avg_frame_rate.den > 0) {
    if (!laserweb_bdmv_rate_matches(
            bdmv_codec, laserweb_player.video_bdmv_format,
            laserweb_player.video_bdmv_rate, stream->avg_frame_rate.num,
            stream->avg_frame_rate.den)) {
      return LASERWEB_BLURAY_ERROR_STREAM;
    }
    laserweb_player.video_avg_frame_rate_num = stream->avg_frame_rate.num;
    laserweb_player.video_avg_frame_rate_den = stream->avg_frame_rate.den;
  }
  if (stream->r_frame_rate.num > 0 && stream->r_frame_rate.den > 0) {
    if (!laserweb_bdmv_rate_matches(
            bdmv_codec, laserweb_player.video_bdmv_format,
            laserweb_player.video_bdmv_rate, stream->r_frame_rate.num,
            stream->r_frame_rate.den)) {
      return LASERWEB_BLURAY_ERROR_STREAM;
    }
    laserweb_player.video_r_frame_rate_num = stream->r_frame_rate.num;
    laserweb_player.video_r_frame_rate_den = stream->r_frame_rate.den;
  }
  return LASERWEB_BLURAY_ERROR_NONE;
}

int laserweb_bluray_player_open(int title) {
  const AVInputFormat *input;
  const BLURAY_DISC_INFO *disc_info;
  BLURAY_TITLE_INFO *title_info = NULL;
  laserweb_bdmv_video_metadata video_metadata = {0};
  uint8_t *avio_buffer = NULL;
  uint32_t title_count;
  int64_t duration_ms;
  int result;

  if (laserweb_player.opened || laserweb_player.bluray != NULL ||
      laserweb_player.format != NULL || laserweb_player.avio != NULL) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_STATE);
  }
  laserweb_player.error = LASERWEB_BLURAY_ERROR_NONE;
  laserweb_player.diagnostic_stage = 1;
  laserweb_diag_encrypted = 0;
  laserweb_diag_skipped = 0;
  laserweb_diag_active = 0;
  memset(laserweb_diag_stat, 0, sizeof(laserweb_diag_stat));
  laserweb_diag_messages_length = 0;
  laserweb_diag_messages[0] = '\0';
  bd_set_debug_handler(laserweb_diag_log);
  bd_set_debug_mask(0x00800);
  laserweb_diag_active = 1;
  laserweb_player.video_packets = 0;
  laserweb_player.audio_frames = 0;
  if (title < 1 || title > (int)LASERWEB_BLURAY_MAX_TITLES) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_ARGUMENT);
  }

  av_log_set_level(LASERWEB_BLURAY_LOG_LEVEL);
  input = av_find_input_format("mpegts");
  if (input == NULL || avcodec_find_decoder(AV_CODEC_ID_AC3) == NULL ||
      avcodec_find_decoder(AV_CODEC_ID_H264) != NULL ||
      avcodec_find_decoder(AV_CODEC_ID_HEVC) != NULL) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_COMPONENT);
  }

  laserweb_player.bluray = bd_init();
  if (laserweb_player.bluray == NULL) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_MEMORY);
  }
  if (!bd_open_stream(laserweb_player.bluray, NULL,
                      laserweb_bluray_read_blocks)) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_DEMUX_OPEN);
  }
  laserweb_player.diagnostic_stage = 2;
  disc_info = bd_get_disc_info(laserweb_player.bluray);
  /* The AACS/BD+/BD-J marker gate runs earlier, in the catalog probe. Here
   * the flags are only recorded, so the ?protectedAttempt=1 diagnostic can
   * show where a protected disc fails. There is no AACS or BD+ library and
   * no key: libbluray reports encrypted units ("Stream seems to be
   * encrypted") when it reads them. */
  if (disc_info != NULL) {
    laserweb_diag_stat[8] = (disc_info->bluray_detected ? 1 : 0) |
        (disc_info->aacs_detected ? 2 : 0) |
        (disc_info->libaacs_detected ? 4 : 0) |
        (disc_info->aacs_handled ? 8 : 0) |
        (disc_info->bdplus_detected ? 16 : 0) |
        (disc_info->libbdplus_detected ? 32 : 0) |
        (disc_info->bdj_detected ? 64 : 0);
  }
  if (disc_info == NULL || !disc_info->bluray_detected) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_PROTECTED_OR_UNSUPPORTED);
  }
  laserweb_player.diagnostic_stage = 3;
  title_count = bd_get_titles(laserweb_player.bluray, TITLES_RELEVANT, 0);
  if (title_count == 0 || title_count > LASERWEB_BLURAY_MAX_TITLES) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_STREAM);
  }
  laserweb_player.diagnostic_stage = 4;
  laserweb_diag_stat[10] = (int)title_count;
  /* Diagnostic switch: protected discs are never cataloged by the page, so
   * open libbluray's own main title (normally the feature) on them. */
  if (disc_info->aacs_detected || disc_info->bdplus_detected ||
      disc_info->bdj_detected) {
    int main_title = bd_get_main_title(laserweb_player.bluray);
    BLURAY_TITLE_INFO *candidate_info;
    laserweb_bdmv_video_metadata candidate_metadata;
    uint32_t candidate;
    int supported = 0;
    if (main_title >= 0 && (uint32_t)main_title < title_count) {
      title = main_title + 1;
    }
    /* If that title's streams are outside laserweb's supported set, use the
     * first title inside it. Every title on the disc sits under the same
     * access control, so any of them shows the read-time result. */
    candidate_info = bd_get_title_info(laserweb_player.bluray,
                                       (uint32_t)(title - 1), 0);
    supported = laserweb_title_has_supported_streams(candidate_info,
                                                     &candidate_metadata);
    bd_free_title_info(candidate_info);
    for (candidate = 0; !supported && candidate < title_count; candidate++) {
      candidate_info = bd_get_title_info(laserweb_player.bluray, candidate, 0);
      supported = laserweb_title_has_supported_streams(candidate_info,
                                                       &candidate_metadata);
      bd_free_title_info(candidate_info);
      if (supported) {
        title = (int)candidate + 1;
      }
    }
  }
  if ((uint32_t)title > title_count) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_ARGUMENT);
  }
  title_info = bd_get_title_info(laserweb_player.bluray,
                                 (uint32_t)(title - 1), 0);
  if (!laserweb_title_has_supported_streams(title_info, &video_metadata)) {
    bd_free_title_info(title_info);
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_UNSUPPORTED_CODEC);
  }
  laserweb_player.diagnostic_stage = 5;
  duration_ms = av_rescale_q((int64_t)title_info->duration,
                             (AVRational){1, LASERWEB_BLURAY_CLOCK},
                             (AVRational){1, 1000});
  laserweb_player.video_bdmv_format = video_metadata.format;
  laserweb_player.video_bdmv_rate = video_metadata.rate;
  laserweb_player.video_bdmv_aspect = video_metadata.aspect;
  switch (video_metadata.codec) {
    case BLURAY_STREAM_TYPE_VIDEO_H264:
      laserweb_player.video_codec = LASERWEB_VIDEO_CODEC_H264;
      break;
    case BLURAY_STREAM_TYPE_VIDEO_HEVC:
      laserweb_player.video_codec = LASERWEB_VIDEO_CODEC_HEVC;
      break;
    case BLURAY_STREAM_TYPE_VIDEO_VC1:
      laserweb_player.video_codec = LASERWEB_VIDEO_CODEC_VC1;
      break;
    case BLURAY_STREAM_TYPE_VIDEO_MPEG2:
      laserweb_player.video_codec = LASERWEB_VIDEO_CODEC_MPEG2;
      break;
    case BLURAY_STREAM_TYPE_VIDEO_MPEG1:
      laserweb_player.video_codec = LASERWEB_VIDEO_CODEC_MPEG1;
      break;
    default:
      laserweb_release();
      return laserweb_fail(LASERWEB_BLURAY_ERROR_UNSUPPORTED_CODEC);
  }
  laserweb_player.video_dynamic_range_type =
      video_metadata.dynamic_range_type;
  laserweb_player.video_color_space = video_metadata.color_space;
  laserweb_player.video_cr_flag = video_metadata.cr_flag;
  laserweb_player.video_hdr_plus_flag = video_metadata.hdr_plus_flag;
  bd_free_title_info(title_info);
  title_info = NULL;
  if (duration_ms <= 0 || duration_ms > LASERWEB_BLURAY_MAX_DURATION_MS) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_STREAM);
  }
  laserweb_diag_stat[9] = title;
  if (!bd_select_title(laserweb_player.bluray, (uint32_t)(title - 1))) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_DEMUX_OPEN);
  }
  laserweb_player.diagnostic_stage = 6;

  avio_buffer = av_malloc(LASERWEB_BLURAY_AVIO_BUFFER_SIZE);
  if (avio_buffer == NULL) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_MEMORY);
  }
  laserweb_player.avio = avio_alloc_context(
      avio_buffer, LASERWEB_BLURAY_AVIO_BUFFER_SIZE, 0,
      laserweb_player.bluray, laserweb_bluray_read_packet, NULL,
      laserweb_bluray_seek_bytes);
  if (laserweb_player.avio == NULL) {
    av_free(avio_buffer);
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_MEMORY);
  }
  laserweb_player.diagnostic_stage = 7;
  /* Diagnostic: from here on keep only read-path messages, at libbluray's
   * BLURAY|STREAM trace levels as well as CRIT. */
  laserweb_diag_messages_length = 0;
  laserweb_diag_messages[0] = '\0';
  laserweb_diag_stat[14] = (int)(bd_get_title_size(laserweb_player.bluray) / 6144);
  bd_set_debug_mask(0x00800 | 0x00040 | 0x04000);
  laserweb_player.format = avformat_alloc_context();
  if (laserweb_player.format == NULL) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_MEMORY);
  }
  laserweb_player.format->pb = laserweb_player.avio;
  laserweb_player.format->flags |= AVFMT_FLAG_CUSTOM_IO;
  laserweb_player.format->probesize = 4 * 1024 * 1024;
  laserweb_player.format->max_analyze_duration = 5 * AV_TIME_BASE;
  result = avformat_open_input(&laserweb_player.format, NULL, input, NULL);
  if (result < 0) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_DEMUX_OPEN);
  }
  laserweb_player.diagnostic_stage = 8;
  result = avformat_find_stream_info(laserweb_player.format, NULL);
  /*
   * A parser-only video build can report an incomplete global result because
   * no software AVC/HEVC decoder exists. Continue only when the demuxer did
   * discover streams; the explicit video/audio validators below remain the
   * authoritative fail-closed gate.
   */
  if (result < 0 && laserweb_player.format->nb_streams == 0) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_STREAM);
  }
  laserweb_player.diagnostic_stage = 9;
  result = laserweb_open_video_stream();
  if (result == LASERWEB_BLURAY_ERROR_NONE) {
    laserweb_player.diagnostic_stage = 10;
  }
  if (result == LASERWEB_BLURAY_ERROR_NONE) {
    result = laserweb_open_audio_decoder();
  }
  if (result != LASERWEB_BLURAY_ERROR_NONE) {
    laserweb_release();
    return laserweb_fail(result);
  }
  laserweb_player.diagnostic_stage = 11;
  laserweb_player.packet = av_packet_alloc();
  laserweb_player.video_packet = av_packet_alloc();
  laserweb_player.frame = av_frame_alloc();
  laserweb_player.decoded_audio = av_frame_alloc();
  if (laserweb_player.packet == NULL || laserweb_player.video_packet == NULL ||
      laserweb_player.frame == NULL || laserweb_player.decoded_audio == NULL) {
    laserweb_release();
    return laserweb_fail(LASERWEB_BLURAY_ERROR_MEMORY);
  }
  laserweb_player.title_count = (int)title_count;
  laserweb_player.current_title = title;
  laserweb_player.duration_ms = (int)duration_ms;
  laserweb_player.position_ms = 0;
  laserweb_player.waiting_for_video_random_access = 1;
  laserweb_player.allow_recovery_point = 0;
  laserweb_player.prepend_parameter_sets_to_next_video = 0;
  laserweb_player.video_packet_random_access_kind =
      LASERWEB_VIDEO_RANDOM_ACCESS_NONE;
  laserweb_player.opened = 1;
  laserweb_player.diagnostic_stage = 12;
  return 0;
}

static void laserweb_update_position(void) {
  uint64_t ticks;
  uint64_t milliseconds;

  if (laserweb_player.bluray == NULL) return;
  ticks = bd_tell_time(laserweb_player.bluray);
  milliseconds = ticks / (LASERWEB_BLURAY_CLOCK / 1000U);
  if (milliseconds <= (uint64_t)laserweb_player.duration_ms) {
    laserweb_player.position_ms = (int)milliseconds;
  }
}

static int laserweb_expose_video_packet(void) {
  enum laserweb_video_random_access_kind random_access_kind =
      LASERWEB_VIDEO_RANDOM_ACCESS_NONE;
  int parameter_sets_before_vcl = 0;
  int random_access = 0;
  int result;

  if (laserweb_player.packet->data == NULL ||
      laserweb_player.packet->size <= 0 ||
      laserweb_player.packet->size > LASERWEB_BLURAY_MAX_VIDEO_PACKET_SIZE) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_OUTPUT);
  }
  if (laserweb_player.video_codec == LASERWEB_VIDEO_CODEC_H264) {
    laserweb_h264_packet_shape shape = laserweb_h264_shape(
        laserweb_player.packet->data, laserweb_player.packet->size);
    parameter_sets_before_vcl = shape.parameter_sets_before_vcl;
    random_access_kind =
        shape.idr
            ? LASERWEB_VIDEO_RANDOM_ACCESS_IDR
            : shape.recovery_point_zero
                  ? LASERWEB_VIDEO_RANDOM_ACCESS_H264_RECOVERY_POINT_ZERO
                  : LASERWEB_VIDEO_RANDOM_ACCESS_NONE;
    random_access = shape.idr ||
                    (laserweb_player.allow_recovery_point &&
                     shape.recovery_point_zero);
  } else if (laserweb_player.video_codec == LASERWEB_VIDEO_CODEC_HEVC) {
    laserweb_hevc_packet_shape shape = laserweb_hevc_shape(
        laserweb_player.packet->data, laserweb_player.packet->size);
    if (!shape.valid) return laserweb_fail(LASERWEB_BLURAY_ERROR_OUTPUT);
    parameter_sets_before_vcl = shape.parameter_sets_before_vcl;
    random_access_kind = shape.random_access_kind;
    random_access = random_access_kind != LASERWEB_VIDEO_RANDOM_ACCESS_NONE;
  } else if (laserweb_player.video_codec == LASERWEB_VIDEO_CODEC_VC1 ||
             laserweb_player.video_codec == LASERWEB_VIDEO_CODEC_MPEG2 ||
             laserweb_player.video_codec == LASERWEB_VIDEO_CODEC_MPEG1) {
    random_access =
        (laserweb_player.packet->flags & AV_PKT_FLAG_KEY) != 0;
    random_access_kind = random_access
                             ? LASERWEB_VIDEO_RANDOM_ACCESS_GENERIC_KEY
                             : LASERWEB_VIDEO_RANDOM_ACCESS_NONE;
  } else {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_STATE);
  }
  if (laserweb_player.waiting_for_video_random_access && !random_access) {
    return 0;
  }

  av_packet_unref(laserweb_player.video_packet);
  if ((random_access || laserweb_player.prepend_parameter_sets_to_next_video) &&
      !parameter_sets_before_vcl &&
      laserweb_player.video_parameter_sets != NULL) {
    int total_size;
    if (laserweb_player.video_parameter_sets == NULL ||
        laserweb_player.video_parameter_sets_size <= 0 ||
        laserweb_player.packet->size > LASERWEB_BLURAY_MAX_VIDEO_PACKET_SIZE -
                                           laserweb_player.video_parameter_sets_size) {
      return laserweb_fail(LASERWEB_BLURAY_ERROR_OUTPUT);
    }
    total_size = laserweb_player.video_parameter_sets_size +
                 laserweb_player.packet->size;
    result = av_new_packet(laserweb_player.video_packet, total_size);
    if (result < 0) return laserweb_fail(LASERWEB_BLURAY_ERROR_MEMORY);
    memcpy(laserweb_player.video_packet->data,
           laserweb_player.video_parameter_sets,
           (size_t)laserweb_player.video_parameter_sets_size);
    memcpy(laserweb_player.video_packet->data +
               laserweb_player.video_parameter_sets_size,
           laserweb_player.packet->data, (size_t)laserweb_player.packet->size);
    if (av_packet_copy_props(laserweb_player.video_packet,
                             laserweb_player.packet) < 0) {
      av_packet_unref(laserweb_player.video_packet);
      return laserweb_fail(LASERWEB_BLURAY_ERROR_MEMORY);
    }
  } else {
    if (av_packet_ref(laserweb_player.video_packet,
                      laserweb_player.packet) < 0) {
      return laserweb_fail(LASERWEB_BLURAY_ERROR_MEMORY);
    }
  }
  if ((laserweb_player.video_codec == LASERWEB_VIDEO_CODEC_H264 &&
       random_access_kind == LASERWEB_VIDEO_RANDOM_ACCESS_IDR) ||
      (laserweb_player.video_codec == LASERWEB_VIDEO_CODEC_HEVC &&
       random_access_kind != LASERWEB_VIDEO_RANDOM_ACCESS_NONE) ||
      random_access_kind == LASERWEB_VIDEO_RANDOM_ACCESS_GENERIC_KEY) {
    laserweb_player.video_packet->flags |= AV_PKT_FLAG_KEY;
  } else {
    laserweb_player.video_packet->flags &= ~AV_PKT_FLAG_KEY;
  }
  laserweb_player.video_packet_random_access_kind = random_access_kind;
  if (laserweb_player.video_packet_random_access_kind !=
      LASERWEB_VIDEO_RANDOM_ACCESS_NONE) {
    laserweb_player.waiting_for_video_random_access = 0;
    laserweb_player.allow_recovery_point = 0;
  }
  laserweb_player.prepend_parameter_sets_to_next_video = 0;
  laserweb_player.current_event = LASERWEB_BLURAY_EVENT_VIDEO;
  laserweb_player.time_base_num =
      laserweb_player.format->streams[laserweb_player.video_stream]->time_base.num;
  laserweb_player.time_base_den =
      laserweb_player.format->streams[laserweb_player.video_stream]->time_base.den;
  laserweb_player.video_packets++;
  laserweb_update_position();
  return LASERWEB_BLURAY_EVENT_VIDEO;
}

static int laserweb_expose_audio_frame(void) {
  int channels = laserweb_player.frame->ch_layout.nb_channels;
  int channel;

  if (laserweb_player.frame->format != AV_SAMPLE_FMT_FLTP || channels < 1 ||
      channels > 8 || laserweb_player.frame->nb_samples < 1 ||
      laserweb_player.frame->nb_samples > 16384 ||
      laserweb_player.frame->sample_rate < 8000 ||
      laserweb_player.frame->sample_rate > 192000 ||
      laserweb_player.frame->extended_data == NULL ||
      laserweb_player.frame->ch_layout.order != AV_CHANNEL_ORDER_NATIVE) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_OUTPUT);
  }
  for (channel = 0; channel < channels; channel++) {
    if (laserweb_player.frame->extended_data[channel] == NULL) {
      return laserweb_fail(LASERWEB_BLURAY_ERROR_OUTPUT);
    }
  }
  laserweb_player.current_event = LASERWEB_BLURAY_EVENT_AUDIO;
  laserweb_player.time_base_num =
      laserweb_player.format->streams[laserweb_player.audio_stream]->time_base.num;
  laserweb_player.time_base_den =
      laserweb_player.format->streams[laserweb_player.audio_stream]->time_base.den;
  laserweb_player.audio_frames++;
  laserweb_update_position();
  return LASERWEB_BLURAY_EVENT_AUDIO;
}

static int laserweb_audio_converter_matches(const AVFrame *input) {
  return laserweb_player.audio_converter != NULL &&
         laserweb_player.audio_converter_format == input->format &&
         laserweb_player.audio_converter_sample_rate == input->sample_rate &&
         av_channel_layout_compare(&laserweb_player.audio_converter_layout,
                                   &input->ch_layout) == 0;
}

static int laserweb_convert_audio_frame(void) {
  AVFrame *input = laserweb_player.decoded_audio;
  AVFrame *output = laserweb_player.frame;
  int result;

  if (input == NULL || input->nb_samples < 1 || input->nb_samples > 16384 ||
      input->sample_rate < 8000 || input->sample_rate > 192000 ||
      !av_channel_layout_check(&input->ch_layout) ||
      input->ch_layout.nb_channels < 1 || input->ch_layout.nb_channels > 8) {
    return LASERWEB_BLURAY_ERROR_OUTPUT;
  }
  if (!laserweb_audio_converter_matches(input)) {
    swr_free(&laserweb_player.audio_converter);
    av_channel_layout_uninit(&laserweb_player.audio_converter_layout);
    laserweb_player.audio_converter_format = AV_SAMPLE_FMT_NONE;
    laserweb_player.audio_converter_sample_rate = 0;
    result = swr_alloc_set_opts2(
        &laserweb_player.audio_converter, &input->ch_layout, AV_SAMPLE_FMT_FLTP,
        input->sample_rate, &input->ch_layout,
        (enum AVSampleFormat)input->format, input->sample_rate, 0, NULL);
    if (result < 0 || laserweb_player.audio_converter == NULL ||
        swr_init(laserweb_player.audio_converter) < 0 ||
        av_channel_layout_copy(&laserweb_player.audio_converter_layout,
                               &input->ch_layout) < 0) {
      swr_free(&laserweb_player.audio_converter);
      av_channel_layout_uninit(&laserweb_player.audio_converter_layout);
      return LASERWEB_BLURAY_ERROR_DECODER;
    }
    laserweb_player.audio_converter_format =
        (enum AVSampleFormat)input->format;
    laserweb_player.audio_converter_sample_rate = input->sample_rate;
  }
  av_frame_unref(output);
  output->format = AV_SAMPLE_FMT_FLTP;
  output->sample_rate = input->sample_rate;
  output->nb_samples = input->nb_samples;
  if (av_channel_layout_copy(&output->ch_layout, &input->ch_layout) < 0 ||
      av_frame_get_buffer(output, 0) < 0) {
    av_frame_unref(output);
    return LASERWEB_BLURAY_ERROR_MEMORY;
  }
  result = swr_convert(laserweb_player.audio_converter,
                       output->extended_data, output->nb_samples,
                       (const uint8_t *const *)input->extended_data,
                       input->nb_samples);
  if (result != input->nb_samples) {
    av_frame_unref(output);
    return LASERWEB_BLURAY_ERROR_DECODER;
  }
  output->nb_samples = result;
  output->pts = input->pts;
  output->pkt_dts = input->pkt_dts;
  output->duration = input->duration;
  return LASERWEB_BLURAY_ERROR_NONE;
}

static int laserweb_receive_audio(void) {
  int result = avcodec_receive_frame(laserweb_player.audio_decoder,
                                     laserweb_player.decoded_audio);
  if (result == 0) {
    int conversion = laserweb_convert_audio_frame();
    av_frame_unref(laserweb_player.decoded_audio);
    if (conversion != LASERWEB_BLURAY_ERROR_NONE) {
      return laserweb_fail(conversion);
    }
    return laserweb_expose_audio_frame();
  }
  if (result == AVERROR(EAGAIN)) {
    if (laserweb_player.drain == LASERWEB_BLURAY_DRAIN_AUDIO_RECEIVE) {
      return laserweb_fail(LASERWEB_BLURAY_ERROR_DECODE_RECEIVE);
    }
    return LASERWEB_BLURAY_EVENT_YIELD;
  }
  if (result == AVERROR_EOF &&
      laserweb_player.drain == LASERWEB_BLURAY_DRAIN_AUDIO_RECEIVE) {
    laserweb_player.drain = LASERWEB_BLURAY_DRAIN_DONE;
    return LASERWEB_BLURAY_EVENT_YIELD;
  }
  return laserweb_fail(LASERWEB_BLURAY_ERROR_DECODE_RECEIVE);
}

int laserweb_bluray_player_pump(int max_packets) {
  int packets_read = 0;

  if (!laserweb_player.opened) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_STATE);
  }
  if (laserweb_player.error != LASERWEB_BLURAY_ERROR_NONE) {
    return -laserweb_player.error;
  }
  if (max_packets < 1 || max_packets > 64) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_ARGUMENT);
  }
  av_frame_unref(laserweb_player.frame);
  av_frame_unref(laserweb_player.decoded_audio);
  av_packet_unref(laserweb_player.video_packet);
  laserweb_player.current_event = LASERWEB_BLURAY_EVENT_YIELD;

  for (;;) {
    int result;
    if (laserweb_player.drain == LASERWEB_BLURAY_DRAIN_AUDIO_RECEIVE) {
      result = laserweb_receive_audio();
      if (result != LASERWEB_BLURAY_EVENT_YIELD) return result;
      continue;
    }
    if (laserweb_player.drain == LASERWEB_BLURAY_DRAIN_AUDIO_SEND) {
      result = avcodec_send_packet(laserweb_player.audio_decoder, NULL);
      if (result == AVERROR_EOF) {
        laserweb_player.drain = LASERWEB_BLURAY_DRAIN_DONE;
      } else if (result < 0) {
        return laserweb_fail(LASERWEB_BLURAY_ERROR_DECODE_SEND);
      } else {
        laserweb_player.drain = LASERWEB_BLURAY_DRAIN_AUDIO_RECEIVE;
      }
      continue;
    }
    if (laserweb_player.drain == LASERWEB_BLURAY_DRAIN_DONE) {
      return LASERWEB_BLURAY_EVENT_EOF;
    }
    if (laserweb_player.drain != LASERWEB_BLURAY_DRAIN_NONE) {
      return laserweb_fail(LASERWEB_BLURAY_ERROR_STATE);
    }

    result = laserweb_receive_audio();
    if (result != LASERWEB_BLURAY_EVENT_YIELD) return result;
    if (packets_read >= max_packets) return LASERWEB_BLURAY_EVENT_YIELD;

    result = av_read_frame(laserweb_player.format, laserweb_player.packet);
    if (result == AVERROR_EOF) {
      laserweb_player.drain = LASERWEB_BLURAY_DRAIN_AUDIO_SEND;
      continue;
    }
    if (result < 0) {
      return laserweb_fail(LASERWEB_BLURAY_ERROR_DEMUX_READ);
    }
    packets_read++;
    if (laserweb_player.packet->stream_index == laserweb_player.video_stream) {
      result = laserweb_expose_video_packet();
      av_packet_unref(laserweb_player.packet);
      if (result < 0) return result;
      if (result == LASERWEB_BLURAY_EVENT_VIDEO) return result;
      continue;
    }
    if (laserweb_player.packet->stream_index == laserweb_player.audio_stream) {
      result = avcodec_send_packet(laserweb_player.audio_decoder,
                                   laserweb_player.packet);
      av_packet_unref(laserweb_player.packet);
      if (result < 0) {
        return laserweb_fail(LASERWEB_BLURAY_ERROR_DECODE_SEND);
      }
      continue;
    }
    av_packet_unref(laserweb_player.packet);
  }
}

static void laserweb_reset_decoding(int position_ms,
                                    enum laserweb_bluray_drain_state drain) {
  av_packet_unref(laserweb_player.packet);
  av_packet_unref(laserweb_player.video_packet);
  av_frame_unref(laserweb_player.frame);
  av_frame_unref(laserweb_player.decoded_audio);
  avcodec_flush_buffers(laserweb_player.audio_decoder);
  swr_free(&laserweb_player.audio_converter);
  av_channel_layout_uninit(&laserweb_player.audio_converter_layout);
  laserweb_player.audio_converter_format = AV_SAMPLE_FMT_NONE;
  laserweb_player.audio_converter_sample_rate = 0;
  avformat_flush(laserweb_player.format);
  laserweb_player.current_event = LASERWEB_BLURAY_EVENT_YIELD;
  laserweb_player.drain = drain;
  laserweb_player.time_base_num = 0;
  laserweb_player.time_base_den = 0;
  laserweb_player.position_ms = position_ms;
  laserweb_player.waiting_for_video_random_access = 1;
  laserweb_player.allow_recovery_point = 0;
  laserweb_player.prepend_parameter_sets_to_next_video = 0;
  laserweb_player.video_packet_random_access_kind =
      LASERWEB_VIDEO_RANDOM_ACCESS_NONE;
}

int laserweb_bluray_player_seek(int position_ms) {
  int actual_position_ms;
  int64_t byte_position;
  uint64_t actual_ticks;
  uint64_t ticks;

  if (!laserweb_player.opened) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_STATE);
  }
  if (laserweb_player.error != LASERWEB_BLURAY_ERROR_NONE) {
    return -laserweb_player.error;
  }
  if (laserweb_player.duration_ms <= 0 || position_ms < 0 ||
      position_ms > laserweb_player.duration_ms) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_ARGUMENT);
  }
  if (position_ms == laserweb_player.duration_ms) {
    laserweb_reset_decoding(position_ms, LASERWEB_BLURAY_DRAIN_DONE);
    return 0;
  }
  ticks = (uint64_t)position_ms * (LASERWEB_BLURAY_CLOCK / 1000U);
  byte_position = bd_seek_time(laserweb_player.bluray, ticks);
  if (byte_position < 0) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_SEEK);
  }
  /*
   * bd_seek_time() has already moved libbluray to the selected navigation
   * access point. Calling avio_seek() here would invoke our byte-seek callback
   * and make libbluray perform a second semantic seek while AVIO still
   * describes its old read buffer. Discard that buffer and synchronize AVIO's
   * logical position with the one access-point seek instead.
   */
  avio_flush(laserweb_player.avio);
  laserweb_player.avio->pos = byte_position;
  laserweb_player.avio->eof_reached = 0;
  laserweb_player.avio->error = 0;
  /*
   * Report the navigation access point selected by libbluray, not the later
   * time requested by the caller. Native video seeking can then decode from
   * this real timestamp while withholding preroll pictures until the user's
   * requested presentation time. The EP map is deliberately a seek-before
   * map, but clamp any sub-millisecond rounding surprise defensively.
   */
  actual_ticks = bd_tell_time(laserweb_player.bluray);
  actual_position_ms = (int)(actual_ticks / (LASERWEB_BLURAY_CLOCK / 1000U));
  if (actual_position_ms < 0 || actual_position_ms > position_ms) {
    actual_position_ms = position_ms;
  }
  laserweb_reset_decoding(actual_position_ms, LASERWEB_BLURAY_DRAIN_NONE);
  /*
   * libbluray positions the stream at a navigation access point. AVC may use
   * an open-GOP recovery picture rather than an IDR; HEVC uses an IDR, CRA, or
   * BLA IRAP. Supply the already-validated parameter sets once. AVC's packet
   * key flag remains an IDR-only fact, while the separate random-access export
   * identifies a recovery point for the native WebCodecs compatibility path.
   */
  laserweb_player.allow_recovery_point =
      laserweb_player.video_codec == LASERWEB_VIDEO_CODEC_H264;
  laserweb_player.prepend_parameter_sets_to_next_video = 1;
  return 0;
}

int laserweb_bluray_player_select_title(int title) {
  if (!laserweb_player.opened) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_STATE);
  }
  if (laserweb_player.error != LASERWEB_BLURAY_ERROR_NONE) {
    return -laserweb_player.error;
  }
  if (title < 1 || title > laserweb_player.title_count) {
    return laserweb_fail(LASERWEB_BLURAY_ERROR_ARGUMENT);
  }
  laserweb_release();
  laserweb_player.error = LASERWEB_BLURAY_ERROR_NONE;
  laserweb_player.video_packets = 0;
  laserweb_player.audio_frames = 0;
  return laserweb_bluray_player_open(title);
}

void laserweb_bluray_player_close(void) {
  laserweb_release();
  laserweb_player.error = LASERWEB_BLURAY_ERROR_NONE;
  laserweb_player.video_packets = 0;
  laserweb_player.audio_frames = 0;
  laserweb_player.diagnostic_stage = 0;
}

int laserweb_bluray_player_error_code(void) { return laserweb_player.error; }
int laserweb_bluray_player_diagnostic_stage(void) {
  return laserweb_player.diagnostic_stage;
}
/* 0 units, 1 units with copy-permission bits set, 2 units whose first
 * packet has a TS sync byte, 3 other packets, 4 other packets with a TS sync
 * byte, 5 bytes scanned. */
int laserweb_bluray_player_diagnostic_stat(int which) {
  if (which == 6) return (int)(intptr_t)laserweb_diag_messages;
  if (which == 7) return laserweb_diag_messages_length;
  if (which < 0 || which > 15) return -1;
  return laserweb_diag_stat[which];
}
int laserweb_bluray_player_video_packet_count(void) {
  return laserweb_player.video_packets;
}
int laserweb_bluray_player_audio_frame_count(void) {
  return laserweb_player.audio_frames;
}
int laserweb_bluray_player_audio_codec(void) {
  if (!laserweb_player.opened || laserweb_player.audio_decoder == NULL) {
    return LASERWEB_AUDIO_CODEC_NONE;
  }
  switch (laserweb_player.audio_decoder->codec_id) {
    case AV_CODEC_ID_PCM_BLURAY: return LASERWEB_AUDIO_CODEC_PCM;
    case AV_CODEC_ID_AC3: return LASERWEB_AUDIO_CODEC_AC3;
    case AV_CODEC_ID_EAC3: return LASERWEB_AUDIO_CODEC_EAC3;
    case AV_CODEC_ID_TRUEHD: return LASERWEB_AUDIO_CODEC_TRUEHD;
    case AV_CODEC_ID_MP1: return LASERWEB_AUDIO_CODEC_MP1;
    case AV_CODEC_ID_MP2: return LASERWEB_AUDIO_CODEC_MP2;
    case AV_CODEC_ID_DTS: return LASERWEB_AUDIO_CODEC_DTS;
    default: return LASERWEB_AUDIO_CODEC_NONE;
  }
}
int laserweb_bluray_player_title_count(void) {
  return laserweb_player.opened ? laserweb_player.title_count : 0;
}
int laserweb_bluray_player_current_title(void) {
  return laserweb_player.opened ? laserweb_player.current_title : 0;
}
int laserweb_bluray_player_duration_ms(void) {
  return laserweb_player.opened ? laserweb_player.duration_ms : 0;
}
int laserweb_bluray_player_position_ms(void) {
  return laserweb_player.opened ? laserweb_player.position_ms : 0;
}
int laserweb_bluray_player_seekable(void) {
  return laserweb_player.opened && laserweb_player.duration_ms > 0;
}

int laserweb_bluray_player_video_codec(void) {
  return laserweb_player.opened ? laserweb_player.video_codec
                                : LASERWEB_VIDEO_CODEC_NONE;
}
int laserweb_bluray_player_video_codec_profile_space(void) {
  return laserweb_player.opened ? laserweb_player.video_profile_space : 0;
}
int laserweb_bluray_player_video_codec_tier_flag(void) {
  return laserweb_player.opened ? laserweb_player.video_tier_flag : 0;
}
int laserweb_bluray_player_video_codec_profile_idc(void) {
  return laserweb_player.opened ? laserweb_player.video_profile_idc : 0;
}
int laserweb_bluray_player_video_codec_compatibility_byte(void) {
  return laserweb_player.opened ? laserweb_player.video_compatibility_byte : 0;
}
uint32_t laserweb_bluray_player_video_codec_compatibility_flags(void) {
  return laserweb_player.opened ? laserweb_player.video_compatibility_flags : 0;
}
int laserweb_bluray_player_video_codec_constraint_indicator_byte(int index) {
  return laserweb_player.opened && index >= 0 && index < 6
             ? laserweb_player.video_constraint_indicator_flags[index]
             : 0;
}
int laserweb_bluray_player_video_codec_level_idc(void) {
  return laserweb_player.opened ? laserweb_player.video_level_idc : 0;
}
int laserweb_bluray_player_video_coded_width(void) {
  return laserweb_player.opened ? laserweb_player.video_coded_width : 0;
}
int laserweb_bluray_player_video_coded_height(void) {
  return laserweb_player.opened ? laserweb_player.video_coded_height : 0;
}
int laserweb_bluray_player_video_pixel_format(void) {
  return laserweb_player.opened ? laserweb_player.video_pixel_format : -1;
}
int laserweb_bluray_player_video_bit_depth(void) {
  return laserweb_player.opened ? laserweb_player.video_bit_depth : 0;
}
int laserweb_bluray_player_video_scan_mode(void) {
  return laserweb_player.opened ? laserweb_player.video_scan_mode
                                : LASERWEB_H264_SCAN_UNKNOWN;
}
int laserweb_bluray_player_video_field_order(void) {
  return laserweb_player.opened ? laserweb_player.video_field_order
                                : AV_FIELD_UNKNOWN;
}
int laserweb_bluray_player_video_bdmv_format(void) {
  return laserweb_player.opened ? laserweb_player.video_bdmv_format : 0;
}
int laserweb_bluray_player_video_bdmv_rate(void) {
  return laserweb_player.opened ? laserweb_player.video_bdmv_rate : 0;
}
int laserweb_bluray_player_video_bdmv_aspect(void) {
  return laserweb_player.opened ? laserweb_player.video_bdmv_aspect : 0;
}
int laserweb_bluray_player_video_dynamic_range_type(void) {
  return laserweb_player.opened ? laserweb_player.video_dynamic_range_type : 0;
}
int laserweb_bluray_player_video_color_space(void) {
  return laserweb_player.opened ? laserweb_player.video_color_space : 0;
}
int laserweb_bluray_player_video_cr_flag(void) {
  return laserweb_player.opened ? laserweb_player.video_cr_flag : 0;
}
int laserweb_bluray_player_video_hdr_plus_flag(void) {
  return laserweb_player.opened ? laserweb_player.video_hdr_plus_flag : 0;
}
int laserweb_bluray_player_video_avg_frame_rate_num(void) {
  return laserweb_player.opened ? laserweb_player.video_avg_frame_rate_num : 0;
}
int laserweb_bluray_player_video_avg_frame_rate_den(void) {
  return laserweb_player.opened ? laserweb_player.video_avg_frame_rate_den : 0;
}
int laserweb_bluray_player_video_r_frame_rate_num(void) {
  return laserweb_player.opened ? laserweb_player.video_r_frame_rate_num : 0;
}
int laserweb_bluray_player_video_r_frame_rate_den(void) {
  return laserweb_player.opened ? laserweb_player.video_r_frame_rate_den : 0;
}
uint32_t laserweb_bluray_player_video_packet_pointer(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_VIDEO &&
                 laserweb_player.video_packet != NULL
             ? (uint32_t)(uintptr_t)laserweb_player.video_packet->data
             : 0;
}
int laserweb_bluray_player_video_packet_size(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_VIDEO &&
                 laserweb_player.video_packet != NULL
             ? laserweb_player.video_packet->size
             : 0;
}
int laserweb_bluray_player_video_packet_keyframe(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_VIDEO &&
                 laserweb_player.video_packet != NULL &&
                 (laserweb_player.video_packet->flags & AV_PKT_FLAG_KEY) != 0;
}
int laserweb_bluray_player_video_packet_random_access_kind(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_VIDEO
             ? laserweb_player.video_packet_random_access_kind
             : LASERWEB_VIDEO_RANDOM_ACCESS_NONE;
}

static int laserweb_bitrate(AVCodecContext *decoder) {
  if (!laserweb_player.opened || decoder == NULL || decoder->bit_rate <= 0 ||
      decoder->bit_rate > INT_MAX) {
    return 0;
  }
  return (int)decoder->bit_rate;
}
int laserweb_bluray_player_audio_stream_channels(void) {
  return laserweb_player.opened && laserweb_player.audio_decoder != NULL
             ? laserweb_player.audio_decoder->ch_layout.nb_channels
             : 0;
}
int laserweb_bluray_player_audio_stream_sample_rate(void) {
  return laserweb_player.opened && laserweb_player.audio_decoder != NULL
             ? laserweb_player.audio_decoder->sample_rate
             : 0;
}
int laserweb_bluray_player_audio_bitrate(void) {
  return laserweb_bitrate(laserweb_player.audio_decoder);
}
int laserweb_bluray_player_audio_channels(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_AUDIO
             ? laserweb_player.frame->ch_layout.nb_channels
             : 0;
}
int laserweb_bluray_player_audio_sample_rate(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_AUDIO
             ? laserweb_player.frame->sample_rate
             : 0;
}
int laserweb_bluray_player_audio_format(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_AUDIO
             ? laserweb_player.frame->format
             : -1;
}
int laserweb_bluray_player_audio_samples(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_AUDIO
             ? laserweb_player.frame->nb_samples
             : 0;
}
uint32_t laserweb_bluray_player_audio_plane_pointer(int plane) {
  if (laserweb_player.current_event != LASERWEB_BLURAY_EVENT_AUDIO ||
      plane < 0 || plane >= laserweb_player.frame->ch_layout.nb_channels) {
    return 0;
  }
  return (uint32_t)(uintptr_t)laserweb_player.frame->extended_data[plane];
}
uint32_t laserweb_bluray_player_audio_channel_layout_mask_low(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_AUDIO
             ? (uint32_t)laserweb_player.frame->ch_layout.u.mask
             : 0;
}
uint32_t laserweb_bluray_player_audio_channel_layout_mask_high(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_AUDIO
             ? (uint32_t)(laserweb_player.frame->ch_layout.u.mask >> 32)
             : 0;
}

static const AVPacket *laserweb_current_packet(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_VIDEO
             ? laserweb_player.video_packet
             : NULL;
}
int64_t laserweb_bluray_player_frame_pts(void) {
  const AVPacket *packet = laserweb_current_packet();
  if (packet != NULL) return packet->pts;
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_AUDIO
             ? laserweb_player.frame->pts
             : AV_NOPTS_VALUE;
}
int64_t laserweb_bluray_player_frame_dts(void) {
  const AVPacket *packet = laserweb_current_packet();
  if (packet != NULL) return packet->dts;
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_AUDIO
             ? laserweb_player.frame->pkt_dts
             : AV_NOPTS_VALUE;
}
int64_t laserweb_bluray_player_frame_duration(void) {
  const AVPacket *packet = laserweb_current_packet();
  if (packet != NULL) return packet->duration;
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_AUDIO
             ? laserweb_player.frame->duration
             : 0;
}
int laserweb_bluray_player_time_base_num(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_YIELD
             ? 0
             : laserweb_player.time_base_num;
}
int laserweb_bluray_player_time_base_den(void) {
  return laserweb_player.current_event == LASERWEB_BLURAY_EVENT_YIELD
             ? 0
             : laserweb_player.time_base_den;
}
