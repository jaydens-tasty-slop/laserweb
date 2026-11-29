#ifndef LASERWEB_FFMPEG_AUDIO_DECODER_H
#define LASERWEB_FFMPEG_AUDIO_DECODER_H

#include <stdint.h>

/* Stable values shared with JavaScript. Do not expose FFmpeg enum values. */
enum laserweb_audio_codec {
  LASERWEB_AUDIO_CODEC_PCM_DVD = 1,
  LASERWEB_AUDIO_CODEC_PCM_BLURAY = 2,
  LASERWEB_AUDIO_CODEC_AC3 = 3,
  LASERWEB_AUDIO_CODEC_EAC3 = 4,
  LASERWEB_AUDIO_CODEC_TRUEHD = 5,
  LASERWEB_AUDIO_CODEC_MP1 = 6,
  LASERWEB_AUDIO_CODEC_MP2 = 7,
  LASERWEB_AUDIO_CODEC_DTS = 8,

  /* Explicit format gates: these are not silently treated as another codec. */
  LASERWEB_AUDIO_CODEC_DRA = 101,
  LASERWEB_AUDIO_CODEC_SDDS = 102,
  LASERWEB_AUDIO_CODEC_MPEG2_BC_MULTICHANNEL = 103,
};

enum laserweb_audio_support {
  LASERWEB_AUDIO_SUPPORT_UNSUPPORTED = -1,
  LASERWEB_AUDIO_SUPPORT_UNKNOWN = 0,
  LASERWEB_AUDIO_SUPPORT_SUPPORTED = 1,
};

enum laserweb_audio_event {
  LASERWEB_AUDIO_NEED_INPUT = 0,
  LASERWEB_AUDIO_FRAME = 1,
  LASERWEB_AUDIO_EOF = 2,
};

enum laserweb_audio_error {
  LASERWEB_AUDIO_ERROR_NONE = 0,
  LASERWEB_AUDIO_ERROR_STATE = 1,
  LASERWEB_AUDIO_ERROR_ARGUMENT = 2,
  LASERWEB_AUDIO_ERROR_COMPONENT = 3,
  LASERWEB_AUDIO_ERROR_DECODER = 4,
  LASERWEB_AUDIO_ERROR_MEMORY = 5,
  LASERWEB_AUDIO_ERROR_SEND = 6,
  LASERWEB_AUDIO_ERROR_RECEIVE = 7,
  LASERWEB_AUDIO_ERROR_FORMAT = 8,
  LASERWEB_AUDIO_ERROR_TIMING = 9,
  LASERWEB_AUDIO_ERROR_UNSUPPORTED = 10,
  LASERWEB_AUDIO_ERROR_CONVERT = 11,
};

int laserweb_ffmpeg_audio_decoder_support(int codec);
int laserweb_ffmpeg_audio_decoder_open(int codec);
uintptr_t laserweb_ffmpeg_audio_decoder_input_pointer(void);
int laserweb_ffmpeg_audio_decoder_input_capacity(void);
int laserweb_ffmpeg_audio_decoder_send(int size, int64_t pts, int64_t dts,
                                        int64_t duration);
int laserweb_ffmpeg_audio_decoder_receive(void);
int laserweb_ffmpeg_audio_decoder_flush(void);
int laserweb_ffmpeg_audio_decoder_reset(void);
void laserweb_ffmpeg_audio_decoder_close(void);

int laserweb_ffmpeg_audio_decoder_error_code(void);
int laserweb_ffmpeg_audio_decoder_codec(void);
int laserweb_ffmpeg_audio_decoder_frame_count(void);
int laserweb_ffmpeg_audio_decoder_sample_rate(void);
int laserweb_ffmpeg_audio_decoder_channels(void);
int laserweb_ffmpeg_audio_decoder_samples(void);
int laserweb_ffmpeg_audio_decoder_sample_format(void);
int laserweb_ffmpeg_audio_decoder_source_sample_format(void);
int laserweb_ffmpeg_audio_decoder_channel_id(int channel);
uint64_t laserweb_ffmpeg_audio_decoder_channel_layout_mask(void);
uintptr_t laserweb_ffmpeg_audio_decoder_plane_pointer(int channel);
int laserweb_ffmpeg_audio_decoder_plane_bytes(int channel);
int64_t laserweb_ffmpeg_audio_decoder_pts(void);
int64_t laserweb_ffmpeg_audio_decoder_duration(void);

#endif
