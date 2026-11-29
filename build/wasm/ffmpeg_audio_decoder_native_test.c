#include "ffmpeg_audio_decoder.h"

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(condition)                                                     \
  do {                                                                       \
    if (!(condition)) {                                                      \
      fprintf(stderr, "audio decoder test failed at %s:%d: %s\n", __FILE__, \
              __LINE__, #condition);                                         \
      exit(1);                                                               \
    }                                                                        \
  } while (0)

static void copy_input(const uint8_t *packet, size_t size) {
  uintptr_t pointer = laserweb_ffmpeg_audio_decoder_input_pointer();
  CHECK(pointer != 0);
  CHECK(size <= (size_t)laserweb_ffmpeg_audio_decoder_input_capacity());
  memcpy((void *)pointer, packet, size);
}

static void expect_frame(int codec, const uint8_t *packet, size_t size,
                         int expected_rate, int expected_channels,
                         int expected_samples, int64_t pts,
                         int64_t duration, int require_signal) {
  int event;
  int channel;
  double magnitude = 0.0;

  CHECK(laserweb_ffmpeg_audio_decoder_open(codec) == 0);
  copy_input(packet, size);
  CHECK(laserweb_ffmpeg_audio_decoder_send((int)size, pts, pts, duration) == 0);
  CHECK(((const uint8_t *)laserweb_ffmpeg_audio_decoder_input_pointer())[0] == 0);
  event = laserweb_ffmpeg_audio_decoder_receive();
  CHECK(event == LASERWEB_AUDIO_FRAME);
  CHECK(laserweb_ffmpeg_audio_decoder_codec() == codec);
  CHECK(laserweb_ffmpeg_audio_decoder_sample_rate() == expected_rate);
  CHECK(laserweb_ffmpeg_audio_decoder_channels() == expected_channels);
  if (expected_samples > 0) {
    CHECK(laserweb_ffmpeg_audio_decoder_samples() == expected_samples);
  } else {
    CHECK(laserweb_ffmpeg_audio_decoder_samples() > 0);
    CHECK(laserweb_ffmpeg_audio_decoder_samples() <= 65536);
  }
  CHECK(laserweb_ffmpeg_audio_decoder_sample_format() == 8); /* FLTP */
  CHECK(laserweb_ffmpeg_audio_decoder_pts() == pts);
  CHECK(laserweb_ffmpeg_audio_decoder_duration() == duration);
  CHECK(laserweb_ffmpeg_audio_decoder_frame_count() == 1);
  for (channel = 0; channel < expected_channels; channel++) {
    const float *samples = (const float *)(uintptr_t)
        laserweb_ffmpeg_audio_decoder_plane_pointer(channel);
    int index;
    CHECK(samples != NULL);
    CHECK(laserweb_ffmpeg_audio_decoder_plane_bytes(channel) ==
          laserweb_ffmpeg_audio_decoder_samples() * (int)sizeof(float));
    CHECK(laserweb_ffmpeg_audio_decoder_channel_id(channel) >= 0);
    for (index = 0;
         index < laserweb_ffmpeg_audio_decoder_samples(); index += 17) {
      CHECK(isfinite(samples[index]));
      CHECK(fabsf(samples[index]) <= 1.01f);
      magnitude += fabsf(samples[index]);
    }
  }
  if (require_signal) CHECK(magnitude > 0.0001);
  CHECK(laserweb_ffmpeg_audio_decoder_receive() == LASERWEB_AUDIO_NEED_INPUT);
  CHECK(laserweb_ffmpeg_audio_decoder_sample_rate() == 0);
  CHECK(laserweb_ffmpeg_audio_decoder_flush() == 0);
  CHECK(laserweb_ffmpeg_audio_decoder_receive() == LASERWEB_AUDIO_EOF);
  laserweb_ffmpeg_audio_decoder_close();
}

static void test_support_contract(void) {
  int codec;
  for (codec = LASERWEB_AUDIO_CODEC_PCM_DVD;
       codec <= LASERWEB_AUDIO_CODEC_DTS; codec++) {
    CHECK(laserweb_ffmpeg_audio_decoder_support(codec) ==
          LASERWEB_AUDIO_SUPPORT_SUPPORTED);
    CHECK(laserweb_ffmpeg_audio_decoder_open(codec) == 0);
    CHECK(laserweb_ffmpeg_audio_decoder_input_capacity() == 1024 * 1024);
    laserweb_ffmpeg_audio_decoder_close();
  }
  for (codec = LASERWEB_AUDIO_CODEC_DRA;
       codec <= LASERWEB_AUDIO_CODEC_MPEG2_BC_MULTICHANNEL; codec++) {
    CHECK(laserweb_ffmpeg_audio_decoder_support(codec) ==
          LASERWEB_AUDIO_SUPPORT_UNSUPPORTED);
    CHECK(laserweb_ffmpeg_audio_decoder_open(codec) ==
          -LASERWEB_AUDIO_ERROR_UNSUPPORTED);
    CHECK(laserweb_ffmpeg_audio_decoder_error_code() ==
          LASERWEB_AUDIO_ERROR_UNSUPPORTED);
    laserweb_ffmpeg_audio_decoder_close();
  }
  CHECK(laserweb_ffmpeg_audio_decoder_support(999) ==
        LASERWEB_AUDIO_SUPPORT_UNKNOWN);
  CHECK(laserweb_ffmpeg_audio_decoder_open(999) ==
        -LASERWEB_AUDIO_ERROR_ARGUMENT);
  laserweb_ffmpeg_audio_decoder_close();
}

static void test_pcm(void) {
  /* DVD LPCM header: 16-bit, 48 kHz, stereo; four interleaved samples. */
  static const uint8_t dvd[] = {
      0x00, 0x01, 0x80,
      0x40, 0x00, 0xc0, 0x00, 0x20, 0x00, 0xe0, 0x00,
      0x10, 0x00, 0xf0, 0x00, 0x00, 0x00, 0x7f, 0xff,
  };
  /* DVD 20/24-bit groups pack four high words followed by low bits. */
  static const uint8_t dvd20[] = {
      0x00, 0x41, 0x80,
      0x40, 0x00, 0xc0, 0x00, 0x20, 0x00, 0xe0, 0x00, 0x00, 0x00,
  };
  static const uint8_t dvd24[] = {
      0x00, 0x81, 0x80,
      0x40, 0x00, 0xc0, 0x00, 0x20, 0x00, 0xe0, 0x00,
      0x00, 0x00, 0x00, 0x00,
  };
  /* Blu-ray LPCM header: 16-bit, 48 kHz, stereo; same sample values. */
  static const uint8_t bluray16[] = {
      0x00, 0x00, 0x31, 0x40,
      0x40, 0x00, 0xc0, 0x00, 0x20, 0x00, 0xe0, 0x00,
      0x10, 0x00, 0xf0, 0x00, 0x00, 0x00, 0x7f, 0xff,
  };
  /* Blu-ray LPCM header: 24-bit, 192 kHz, 7.1; one nonzero sample. */
  static const uint8_t bluray24_71[] = {
      0x00, 0x00, 0xb5, 0xc0,
      0x40, 0x00, 0x00, 0x30, 0x00, 0x00,
      0x20, 0x00, 0x00, 0x10, 0x00, 0x00,
      0xf0, 0x00, 0x00, 0xe0, 0x00, 0x00,
      0xd0, 0x00, 0x00, 0xc0, 0x00, 0x00,
  };

  expect_frame(LASERWEB_AUDIO_CODEC_PCM_DVD, dvd, sizeof(dvd), 48000, 2, 4,
               1000, 83, 1);
  expect_frame(LASERWEB_AUDIO_CODEC_PCM_DVD, dvd20, sizeof(dvd20), 48000, 2,
               2, 1100, 42, 1);
  expect_frame(LASERWEB_AUDIO_CODEC_PCM_DVD, dvd24, sizeof(dvd24), 48000, 2,
               2, 1200, 42, 1);
  expect_frame(LASERWEB_AUDIO_CODEC_PCM_BLURAY, bluray16, sizeof(bluray16),
               48000, 2, 4, 2000, 83, 1);
  expect_frame(LASERWEB_AUDIO_CODEC_PCM_BLURAY, bluray24_71,
               sizeof(bluray24_71), 192000, 8, 1, 3000, 6, 1);
}

static uint8_t *read_packet(const char *path, size_t *size) {
  FILE *file;
  long length;
  uint8_t *data;
  file = fopen(path, "rb");
  CHECK(file != NULL);
  CHECK(fseek(file, 0, SEEK_END) == 0);
  length = ftell(file);
  CHECK(length > 0 && length <= 1024 * 1024);
  CHECK(fseek(file, 0, SEEK_SET) == 0);
  data = malloc((size_t)length);
  CHECK(data != NULL);
  CHECK(fread(data, 1, (size_t)length, file) == (size_t)length);
  CHECK(fclose(file) == 0);
  *size = (size_t)length;
  return data;
}

static void test_compressed_packet(int codec, const char *path) {
  size_t size;
  uint8_t *packet = read_packet(path, &size);
  expect_frame(codec, packet, size, 48000, 2, 0,
               10000 + codec, 100000, 1);
  free(packet);
}

int main(int argc, char **argv) {
  int index;
  test_support_contract();
  test_pcm();
  CHECK((argc - 1) % 2 == 0);
  for (index = 1; index < argc; index += 2) {
    int codec = atoi(argv[index]);
    CHECK(codec >= LASERWEB_AUDIO_CODEC_AC3 &&
          codec <= LASERWEB_AUDIO_CODEC_DTS);
    test_compressed_packet(codec, argv[index + 1]);
  }
  puts("codec-neutral audio decoder native checks passed");
  return 0;
}
