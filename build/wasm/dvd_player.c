/*
 * LASERWEB's Worker-owned DVD-Video playback boundary.
 *
 * The combined binary links FFmpeg's GPL dvdvideo demuxer, libdvdnav, and
 * libdvdread and is therefore GPL-2.0-or-later.  It intentionally supports
 * clear DVD-Video sectors only.  It has no filesystem, network, dynamic
 * loader, libdvdcss, AACS, or BD+ path.
 *
 * A frame returned by laserweb_dvd_player_pump remains valid only until the
 * next pump or close call.  The Worker must synchronously copy its planes and
 * must not retain a view into growable WebAssembly memory.
 */

#include <errno.h>
#include <limits.h>
#include <stdarg.h>
#include <stdint.h>
#include <string.h>

#include <dvdnav/dvdnav.h>
#include <dvdread/dvd_reader.h>
#include <dvdread/ifo_read.h>
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/dict.h>
#include <libavutil/error.h>
#include <libavutil/frame.h>
#include <libavutil/log.h>
#include <libavutil/mathematics.h>
#include <libavutil/pixfmt.h>
#include <libavutil/samplefmt.h>
#include <libswresample/swresample.h>

#define LASERWEB_DVD_BLOCK_SIZE 2048U
#define LASERWEB_MAX_BLOCKS_PER_IMPORT 64
#define LASERWEB_MAX_TITLES 99
#define LASERWEB_MAX_DURATION_MS (24 * 60 * 60 * 1000)
#ifndef LASERWEB_DVD_LOG_LEVEL
#define LASERWEB_DVD_LOG_LEVEL AV_LOG_QUIET
#endif

/* Same-rate float conversion does not dither; keep libswresample hostless. */
uint32_t av_get_random_seed(void) { return UINT32_C(0x4c574456); }

enum laserweb_dvd_player_event {
  LASERWEB_DVD_EVENT_YIELD = 0,
  LASERWEB_DVD_EVENT_VIDEO = 1,
  LASERWEB_DVD_EVENT_AUDIO = 2,
  LASERWEB_DVD_EVENT_EOF = 3,
};

enum laserweb_dvd_player_error {
  LASERWEB_DVD_ERROR_NONE = 0,
  LASERWEB_DVD_ERROR_STATE = 1,
  LASERWEB_DVD_ERROR_ARGUMENT = 2,
  LASERWEB_DVD_ERROR_COMPONENT = 3,
  LASERWEB_DVD_ERROR_DEMUX_OPEN = 4,
  LASERWEB_DVD_ERROR_OPTION = 5,
  LASERWEB_DVD_ERROR_STREAM = 6,
  LASERWEB_DVD_ERROR_DECODER = 7,
  LASERWEB_DVD_ERROR_MEMORY = 8,
  LASERWEB_DVD_ERROR_DEMUX_READ = 9,
  LASERWEB_DVD_ERROR_DECODE_SEND = 10,
  LASERWEB_DVD_ERROR_DECODE_RECEIVE = 11,
  LASERWEB_DVD_ERROR_OUTPUT = 12,
  LASERWEB_DVD_ERROR_SEEK = 13,
};

enum laserweb_dvd_video_codec {
  LASERWEB_DVD_VIDEO_CODEC_MPEG1 = 1,
  LASERWEB_DVD_VIDEO_CODEC_MPEG2 = 2,
};

enum laserweb_dvd_audio_codec {
  LASERWEB_DVD_AUDIO_CODEC_PCM = 1,
  LASERWEB_DVD_AUDIO_CODEC_AC3 = 2,
  LASERWEB_DVD_AUDIO_CODEC_MP1 = 3,
  LASERWEB_DVD_AUDIO_CODEC_MP2 = 4,
  LASERWEB_DVD_AUDIO_CODEC_DTS = 5,
};

enum laserweb_dvd_drain_state {
  LASERWEB_DRAIN_NONE = 0,
  LASERWEB_DRAIN_VIDEO_SEND,
  LASERWEB_DRAIN_VIDEO_RECEIVE,
  LASERWEB_DRAIN_AUDIO_SEND,
  LASERWEB_DRAIN_AUDIO_RECEIVE,
  LASERWEB_DRAIN_DONE,
};

typedef struct laserweb_sector_cursor {
  uint64_t byte_offset;
} laserweb_sector_cursor;

typedef struct laserweb_dvd_player_state {
  AVFormatContext *format;
  AVCodecContext *video_decoder;
  AVCodecContext *audio_decoder;
  AVPacket *packet;
  AVFrame *frame;
  AVFrame *decoded_audio;
  SwrContext *audio_converter;
  AVChannelLayout audio_converter_layout;
  enum AVSampleFormat audio_converter_format;
  int audio_converter_sample_rate;
  AVCodecContext *active_decoder;
  int video_stream;
  int audio_stream;
  int active_event;
  int current_event;
  int opened;
  int error;
  int video_frames;
  int audio_frames;
  int title_count;
  int current_title;
  int duration_ms;
  int position_ms;
  int time_base_num;
  int time_base_den;
  enum laserweb_dvd_drain_state drain;
} laserweb_dvd_player_state;

extern int laserweb_sector_read_blocks(void *destination, int lba,
                                       int block_count);

static int laserweb_ifo_seek(void *opaque, uint64_t byte_offset);
static int laserweb_ifo_read(void *opaque, void *buffer, int byte_count);
static int laserweb_nav_seek(void *opaque, uint64_t byte_offset);
static int laserweb_nav_read(void *opaque, void *buffer, int byte_count);

static laserweb_sector_cursor laserweb_ifo_cursor;
static laserweb_sector_cursor laserweb_nav_cursor;
static dvd_reader_stream_cb laserweb_ifo_callbacks = {
    .pf_seek = laserweb_ifo_seek,
    .pf_read = laserweb_ifo_read,
    .pf_readv = NULL,
};
static dvdnav_stream_cb laserweb_nav_callbacks = {
    .pf_seek = laserweb_nav_seek,
    .pf_read = laserweb_nav_read,
    .pf_readv = NULL,
};
static dvd_logger_cb laserweb_metadata_logger = {
    .pf_log = NULL,
};
static laserweb_dvd_player_state laserweb_player = {
    .video_stream = -1,
    .audio_stream = -1,
    .audio_converter_format = AV_SAMPLE_FMT_NONE,
};

static int laserweb_cursor_seek(laserweb_sector_cursor *cursor,
                                uint64_t byte_offset) {
  uint64_t lba;

  if (cursor == NULL || byte_offset % LASERWEB_DVD_BLOCK_SIZE != 0) return -1;
  lba = byte_offset / LASERWEB_DVD_BLOCK_SIZE;
  if (lba > INT_MAX) return -1;
  cursor->byte_offset = byte_offset;
  return 0;
}

static int laserweb_cursor_read(laserweb_sector_cursor *cursor, void *buffer,
                                int byte_count) {
  uint8_t *destination = buffer;
  uint64_t lba;
  int blocks;
  int completed = 0;

  if (cursor == NULL || buffer == NULL || byte_count <= 0 ||
      byte_count % (int)LASERWEB_DVD_BLOCK_SIZE != 0 ||
      cursor->byte_offset % LASERWEB_DVD_BLOCK_SIZE != 0) {
    return -1;
  }
  lba = cursor->byte_offset / LASERWEB_DVD_BLOCK_SIZE;
  blocks = byte_count / (int)LASERWEB_DVD_BLOCK_SIZE;
  if (lba > INT_MAX || (uint64_t)(blocks - 1) > (uint64_t)INT_MAX - lba) {
    memset(buffer, 0, (size_t)byte_count);
    return -1;
  }

  while (completed < blocks) {
    int chunk = blocks - completed;
    int result;
    if (chunk > LASERWEB_MAX_BLOCKS_PER_IMPORT) {
      chunk = LASERWEB_MAX_BLOCKS_PER_IMPORT;
    }
    result = laserweb_sector_read_blocks(
        destination + (size_t)completed * LASERWEB_DVD_BLOCK_SIZE,
        (int)lba + completed, chunk);
    if (result != chunk) {
      memset(buffer, 0, (size_t)byte_count);
      return -1;
    }
    completed += chunk;
  }
  cursor->byte_offset += (uint64_t)byte_count;
  return byte_count;
}

static int laserweb_ifo_seek(void *opaque, uint64_t byte_offset) {
  (void)opaque;
  return laserweb_cursor_seek(&laserweb_ifo_cursor, byte_offset);
}

static int laserweb_ifo_read(void *opaque, void *buffer, int byte_count) {
  (void)opaque;
  return laserweb_cursor_read(&laserweb_ifo_cursor, buffer, byte_count);
}

static int laserweb_nav_seek(void *opaque, uint64_t byte_offset) {
  (void)opaque;
  return laserweb_cursor_seek(&laserweb_nav_cursor, byte_offset);
}

static int laserweb_nav_read(void *opaque, void *buffer, int byte_count) {
  (void)opaque;
  return laserweb_cursor_read(&laserweb_nav_cursor, buffer, byte_count);
}

static void laserweb_discard_log(void *opaque, dvd_logger_level_t level,
                                 const char *format, va_list arguments) {
  (void)opaque;
  (void)level;
  (void)format;
  (void)arguments;
}

/* Read only the VMGI title table through the same sector callback boundary. */
static int laserweb_probe_title_count(void) {
  dvd_reader_t *reader = NULL;
  ifo_handle_t *vmgi = NULL;
  int title_count = -1;

  laserweb_metadata_logger.pf_log = laserweb_discard_log;
  laserweb_ifo_cursor.byte_offset = 0;
  reader = DVDOpenStream2(&laserweb_ifo_cursor, &laserweb_metadata_logger,
                          &laserweb_ifo_callbacks);
  if (reader == NULL) goto end;
  vmgi = ifoOpenVMGI(reader);
  if (vmgi == NULL || !ifoRead_TT_SRPT(vmgi) || vmgi->tt_srpt == NULL) goto end;
  if (vmgi->tt_srpt->nr_of_srpts < 1 ||
      vmgi->tt_srpt->nr_of_srpts > LASERWEB_MAX_TITLES) {
    goto end;
  }
  title_count = vmgi->tt_srpt->nr_of_srpts;

end:
  if (vmgi != NULL) ifoClose(vmgi);
  if (reader != NULL) DVDClose(reader);
  return title_count;
}

/* wasm-ld --wrap redirects FFmpeg's path opens to these stream opens. */
dvd_reader_t *__wrap_DVDOpen2(void *private_data,
                              const dvd_logger_cb *logger,
                              const char *ignored_path) {
  (void)ignored_path;
  laserweb_ifo_cursor.byte_offset = 0;
  return DVDOpenStream2(private_data, logger, &laserweb_ifo_callbacks);
}

dvdnav_status_t __wrap_dvdnav_open2(dvdnav_t **destination,
                                    void *private_data,
                                    const dvdnav_logger_cb *logger,
                                    const char *ignored_path) {
  (void)ignored_path;
  laserweb_nav_cursor.byte_offset = 0;
  return dvdnav_open_stream2(destination, private_data, logger,
                             &laserweb_nav_callbacks);
}

static int laserweb_fail(int error) {
  laserweb_player.error = error;
  return -error;
}

static void laserweb_release(void) {
  laserweb_player.active_decoder = NULL;
  if (laserweb_player.packet != NULL) av_packet_free(&laserweb_player.packet);
  if (laserweb_player.frame != NULL) av_frame_free(&laserweb_player.frame);
  if (laserweb_player.decoded_audio != NULL) {
    av_frame_free(&laserweb_player.decoded_audio);
  }
  swr_free(&laserweb_player.audio_converter);
  av_channel_layout_uninit(&laserweb_player.audio_converter_layout);
  laserweb_player.audio_converter_format = AV_SAMPLE_FMT_NONE;
  laserweb_player.audio_converter_sample_rate = 0;
  avcodec_free_context(&laserweb_player.video_decoder);
  avcodec_free_context(&laserweb_player.audio_decoder);
  if (laserweb_player.format != NULL) {
    avformat_close_input(&laserweb_player.format);
  }
  laserweb_player.video_stream = -1;
  laserweb_player.audio_stream = -1;
  laserweb_player.title_count = 0;
  laserweb_player.current_title = 0;
  laserweb_player.duration_ms = 0;
  laserweb_player.position_ms = 0;
  laserweb_player.active_event = LASERWEB_DVD_EVENT_YIELD;
  laserweb_player.current_event = LASERWEB_DVD_EVENT_YIELD;
  laserweb_player.opened = 0;
  laserweb_player.drain = LASERWEB_DRAIN_NONE;
  laserweb_player.time_base_num = 0;
  laserweb_player.time_base_den = 0;
  laserweb_ifo_cursor.byte_offset = 0;
  laserweb_nav_cursor.byte_offset = 0;
}

static int laserweb_dvd_codec_supported(enum AVMediaType media_type,
                                        enum AVCodecID codec) {
  if (media_type == AVMEDIA_TYPE_VIDEO) {
    return codec == AV_CODEC_ID_MPEG1VIDEO || codec == AV_CODEC_ID_MPEG2VIDEO;
  }
  if (media_type == AVMEDIA_TYPE_AUDIO) {
    return codec == AV_CODEC_ID_PCM_DVD || codec == AV_CODEC_ID_AC3 ||
           codec == AV_CODEC_ID_MP1 || codec == AV_CODEC_ID_MP2 ||
           codec == AV_CODEC_ID_DTS;
  }
  return 0;
}

static int laserweb_open_decoder(enum AVMediaType media_type,
                                 int *stream_index,
                                 AVCodecContext **decoder_context) {
  const AVCodec *decoder;
  AVCodecParameters *parameters;
  int index;
  int result;

  index = av_find_best_stream(laserweb_player.format, media_type, -1, -1,
                              NULL, 0);
  if (index < 0 || laserweb_player.format->streams[index]->codecpar == NULL ||
      !laserweb_dvd_codec_supported(
          media_type,
          laserweb_player.format->streams[index]->codecpar->codec_id)) {
    unsigned candidate;
    index = -1;
    for (candidate = 0; candidate < laserweb_player.format->nb_streams;
         candidate++) {
      AVCodecParameters *possible =
          laserweb_player.format->streams[candidate]->codecpar;
      if (possible != NULL && possible->codec_type == media_type &&
          laserweb_dvd_codec_supported(media_type, possible->codec_id)) {
        index = (int)candidate;
        break;
      }
    }
  }
  if (index < 0) return LASERWEB_DVD_ERROR_STREAM;
  parameters = laserweb_player.format->streams[index]->codecpar;
  if (parameters == NULL ||
      !laserweb_dvd_codec_supported(media_type, parameters->codec_id)) {
    return LASERWEB_DVD_ERROR_STREAM;
  }
  decoder = avcodec_find_decoder(parameters->codec_id);
  if (decoder == NULL || decoder->id != parameters->codec_id) {
    return LASERWEB_DVD_ERROR_COMPONENT;
  }
  *decoder_context = avcodec_alloc_context3(decoder);
  if (*decoder_context == NULL) return LASERWEB_DVD_ERROR_MEMORY;
  if (avcodec_parameters_to_context(*decoder_context, parameters) < 0) {
    return LASERWEB_DVD_ERROR_DECODER;
  }
  (*decoder_context)->thread_count = 1;
  if (avcodec_open2(*decoder_context, decoder, NULL) < 0) {
    return LASERWEB_DVD_ERROR_DECODER;
  }
  *stream_index = index;
  result = LASERWEB_DVD_ERROR_NONE;
  return result;
}

int laserweb_dvd_player_open(int title) {
  const AVInputFormat *input;
  AVDictionary *options = NULL;
  int title_count;
  int result;

  if (laserweb_player.opened || laserweb_player.format != NULL) {
    return laserweb_fail(LASERWEB_DVD_ERROR_STATE);
  }
  laserweb_player.error = LASERWEB_DVD_ERROR_NONE;
  laserweb_player.video_frames = 0;
  laserweb_player.audio_frames = 0;
  if (title < 1 || title > 99) {
    return laserweb_fail(LASERWEB_DVD_ERROR_ARGUMENT);
  }

  title_count = laserweb_probe_title_count();
  if (title_count < 1) {
    return laserweb_fail(LASERWEB_DVD_ERROR_DEMUX_OPEN);
  }
  if (title > title_count) {
    return laserweb_fail(LASERWEB_DVD_ERROR_ARGUMENT);
  }

  av_log_set_level(LASERWEB_DVD_LOG_LEVEL);
  input = av_find_input_format("dvdvideo");
  if (input == NULL || avcodec_find_decoder(AV_CODEC_ID_MPEG2VIDEO) == NULL ||
      avcodec_find_decoder(AV_CODEC_ID_AC3) == NULL) {
    return laserweb_fail(LASERWEB_DVD_ERROR_COMPONENT);
  }
  if (av_dict_set_int(&options, "title", title, 0) < 0 ||
      av_dict_set(&options, "trim", "0", 0) < 0) {
    av_dict_free(&options);
    return laserweb_fail(LASERWEB_DVD_ERROR_MEMORY);
  }
  result = avformat_open_input(&laserweb_player.format,
                               "laserweb-sector-device", input, &options);
  if (result < 0) {
    av_dict_free(&options);
    laserweb_release();
    return laserweb_fail(LASERWEB_DVD_ERROR_DEMUX_OPEN);
  }
  if (av_dict_count(options) != 0) {
    av_dict_free(&options);
    laserweb_release();
    return laserweb_fail(LASERWEB_DVD_ERROR_OPTION);
  }
  av_dict_free(&options);

  if (avformat_find_stream_info(laserweb_player.format, NULL) < 0) {
    laserweb_release();
    return laserweb_fail(LASERWEB_DVD_ERROR_STREAM);
  }

  if (laserweb_player.format->duration > 0 &&
      laserweb_player.format->duration != AV_NOPTS_VALUE) {
    int64_t duration_ms = av_rescale_q(laserweb_player.format->duration,
                                       AV_TIME_BASE_Q,
                                       (AVRational){1, 1000});
    if (duration_ms > 0 && duration_ms <= LASERWEB_MAX_DURATION_MS) {
      laserweb_player.duration_ms = (int)duration_ms;
    }
  }

  result = laserweb_open_decoder(AVMEDIA_TYPE_VIDEO,
                                 &laserweb_player.video_stream,
                                 &laserweb_player.video_decoder);
  if (result == LASERWEB_DVD_ERROR_NONE) {
    result = laserweb_open_decoder(AVMEDIA_TYPE_AUDIO,
                                   &laserweb_player.audio_stream,
                                   &laserweb_player.audio_decoder);
  }
  if (result != LASERWEB_DVD_ERROR_NONE) {
    laserweb_release();
    return laserweb_fail(result);
  }
  laserweb_player.packet = av_packet_alloc();
  laserweb_player.frame = av_frame_alloc();
  laserweb_player.decoded_audio = av_frame_alloc();
  if (laserweb_player.packet == NULL || laserweb_player.frame == NULL ||
      laserweb_player.decoded_audio == NULL) {
    laserweb_release();
    return laserweb_fail(LASERWEB_DVD_ERROR_MEMORY);
  }
  laserweb_player.title_count = title_count;
  laserweb_player.current_title = title;
  laserweb_player.position_ms = 0;
  laserweb_player.opened = 1;
  return 0;
}

static int laserweb_expose_frame(int event) {
  AVStream *stream;

  if (event == LASERWEB_DVD_EVENT_VIDEO) {
    if (laserweb_player.frame->format != AV_PIX_FMT_YUV420P ||
        laserweb_player.frame->width <= 0 || laserweb_player.frame->height <= 0 ||
        laserweb_player.frame->data[0] == NULL ||
        laserweb_player.frame->data[1] == NULL ||
        laserweb_player.frame->data[2] == NULL) {
      return laserweb_fail(LASERWEB_DVD_ERROR_OUTPUT);
    }
    stream = laserweb_player.format->streams[laserweb_player.video_stream];
    laserweb_player.video_frames++;
  } else if (event == LASERWEB_DVD_EVENT_AUDIO) {
    int channels = laserweb_player.frame->ch_layout.nb_channels;
    int channel;
    if (laserweb_player.frame->format != AV_SAMPLE_FMT_FLTP || channels < 1 ||
        channels > 8 || laserweb_player.frame->nb_samples <= 0 ||
        laserweb_player.frame->sample_rate <= 0 ||
        laserweb_player.frame->extended_data == NULL) {
      return laserweb_fail(LASERWEB_DVD_ERROR_OUTPUT);
    }
    for (channel = 0; channel < channels; channel++) {
      if (laserweb_player.frame->extended_data[channel] == NULL) {
        return laserweb_fail(LASERWEB_DVD_ERROR_OUTPUT);
      }
    }
    stream = laserweb_player.format->streams[laserweb_player.audio_stream];
    laserweb_player.audio_frames++;
  } else {
    return laserweb_fail(LASERWEB_DVD_ERROR_OUTPUT);
  }
  laserweb_player.current_event = event;
  laserweb_player.time_base_num = stream->time_base.num;
  laserweb_player.time_base_den = stream->time_base.den;
  if (laserweb_player.frame->pts != AV_NOPTS_VALUE) {
    int64_t position_ms = av_rescale_q(laserweb_player.frame->pts,
                                       stream->time_base,
                                       (AVRational){1, 1000});
    if (position_ms >= 0 && position_ms <= laserweb_player.duration_ms) {
      laserweb_player.position_ms = (int)position_ms;
    }
  }
  return event;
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
    return LASERWEB_DVD_ERROR_OUTPUT;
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
      return LASERWEB_DVD_ERROR_DECODER;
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
    return LASERWEB_DVD_ERROR_MEMORY;
  }
  result = swr_convert(laserweb_player.audio_converter,
                       output->extended_data, output->nb_samples,
                       (const uint8_t *const *)input->extended_data,
                       input->nb_samples);
  if (result != input->nb_samples) {
    av_frame_unref(output);
    return LASERWEB_DVD_ERROR_DECODER;
  }
  output->nb_samples = result;
  output->pts = input->pts;
  output->pkt_dts = input->pkt_dts;
  output->duration = input->duration;
  return LASERWEB_DVD_ERROR_NONE;
}

static int laserweb_receive_active(void) {
  AVFrame *destination =
      laserweb_player.active_event == LASERWEB_DVD_EVENT_AUDIO
          ? laserweb_player.decoded_audio
          : laserweb_player.frame;
  int result = avcodec_receive_frame(laserweb_player.active_decoder,
                                     destination);
  if (result == 0) {
    if (laserweb_player.active_event == LASERWEB_DVD_EVENT_AUDIO) {
      int conversion = laserweb_convert_audio_frame();
      av_frame_unref(laserweb_player.decoded_audio);
      if (conversion != LASERWEB_DVD_ERROR_NONE) {
        return laserweb_fail(conversion);
      }
    }
    return laserweb_expose_frame(laserweb_player.active_event);
  }
  if (result == AVERROR(EAGAIN)) {
    if (laserweb_player.drain == LASERWEB_DRAIN_VIDEO_RECEIVE ||
        laserweb_player.drain == LASERWEB_DRAIN_AUDIO_RECEIVE) {
      return laserweb_fail(LASERWEB_DVD_ERROR_DECODE_RECEIVE);
    }
    laserweb_player.active_decoder = NULL;
    laserweb_player.active_event = LASERWEB_DVD_EVENT_YIELD;
    return LASERWEB_DVD_EVENT_YIELD;
  }
  if (result == AVERROR_EOF) {
    laserweb_player.active_decoder = NULL;
    laserweb_player.active_event = LASERWEB_DVD_EVENT_YIELD;
    if (laserweb_player.drain == LASERWEB_DRAIN_VIDEO_RECEIVE) {
      laserweb_player.drain = LASERWEB_DRAIN_AUDIO_SEND;
    } else if (laserweb_player.drain == LASERWEB_DRAIN_AUDIO_RECEIVE) {
      laserweb_player.drain = LASERWEB_DRAIN_DONE;
    }
    return LASERWEB_DVD_EVENT_YIELD;
  }
  return laserweb_fail(LASERWEB_DVD_ERROR_DECODE_RECEIVE);
}

static int laserweb_start_drain(AVCodecContext *decoder, int event,
                                enum laserweb_dvd_drain_state receiving,
                                enum laserweb_dvd_drain_state next) {
  int result = avcodec_send_packet(decoder, NULL);
  if (result == AVERROR_EOF) {
    laserweb_player.drain = next;
    return LASERWEB_DVD_EVENT_YIELD;
  }
  if (result < 0) return laserweb_fail(LASERWEB_DVD_ERROR_DECODE_SEND);
  laserweb_player.active_decoder = decoder;
  laserweb_player.active_event = event;
  laserweb_player.drain = receiving;
  return LASERWEB_DVD_EVENT_YIELD;
}

int laserweb_dvd_player_pump(int max_packets) {
  int packets_read = 0;

  if (!laserweb_player.opened) return laserweb_fail(LASERWEB_DVD_ERROR_STATE);
  if (laserweb_player.error != LASERWEB_DVD_ERROR_NONE) {
    return -laserweb_player.error;
  }
  if (max_packets < 1 || max_packets > 64) {
    return laserweb_fail(LASERWEB_DVD_ERROR_ARGUMENT);
  }
  av_frame_unref(laserweb_player.frame);
  av_frame_unref(laserweb_player.decoded_audio);
  laserweb_player.current_event = LASERWEB_DVD_EVENT_YIELD;

  for (;;) {
    int result;
    if (laserweb_player.active_decoder != NULL) {
      result = laserweb_receive_active();
      if (result != LASERWEB_DVD_EVENT_YIELD) return result;
      continue;
    }

    if (laserweb_player.drain == LASERWEB_DRAIN_VIDEO_SEND) {
      result = laserweb_start_drain(laserweb_player.video_decoder,
                                    LASERWEB_DVD_EVENT_VIDEO,
                                    LASERWEB_DRAIN_VIDEO_RECEIVE,
                                    LASERWEB_DRAIN_AUDIO_SEND);
      if (result < 0) return result;
      continue;
    }
    if (laserweb_player.drain == LASERWEB_DRAIN_AUDIO_SEND) {
      result = laserweb_start_drain(laserweb_player.audio_decoder,
                                    LASERWEB_DVD_EVENT_AUDIO,
                                    LASERWEB_DRAIN_AUDIO_RECEIVE,
                                    LASERWEB_DRAIN_DONE);
      if (result < 0) return result;
      continue;
    }
    if (laserweb_player.drain == LASERWEB_DRAIN_DONE) {
      return LASERWEB_DVD_EVENT_EOF;
    }
    if (laserweb_player.drain != LASERWEB_DRAIN_NONE) {
      return laserweb_fail(LASERWEB_DVD_ERROR_STATE);
    }
    if (packets_read >= max_packets) return LASERWEB_DVD_EVENT_YIELD;

    result = av_read_frame(laserweb_player.format, laserweb_player.packet);
    if (result == AVERROR_EOF) {
      laserweb_player.drain = LASERWEB_DRAIN_VIDEO_SEND;
      continue;
    }
    if (result < 0) return laserweb_fail(LASERWEB_DVD_ERROR_DEMUX_READ);
    packets_read++;

    if (laserweb_player.packet->stream_index == laserweb_player.video_stream) {
      laserweb_player.active_decoder = laserweb_player.video_decoder;
      laserweb_player.active_event = LASERWEB_DVD_EVENT_VIDEO;
    } else if (laserweb_player.packet->stream_index ==
               laserweb_player.audio_stream) {
      laserweb_player.active_decoder = laserweb_player.audio_decoder;
      laserweb_player.active_event = LASERWEB_DVD_EVENT_AUDIO;
    } else {
      av_packet_unref(laserweb_player.packet);
      continue;
    }
    result = avcodec_send_packet(laserweb_player.active_decoder,
                                 laserweb_player.packet);
    av_packet_unref(laserweb_player.packet);
    if (result < 0) return laserweb_fail(LASERWEB_DVD_ERROR_DECODE_SEND);
  }
}

static void laserweb_reset_decoding(int position_ms,
                                    enum laserweb_dvd_drain_state drain) {
  av_packet_unref(laserweb_player.packet);
  av_frame_unref(laserweb_player.frame);
  av_frame_unref(laserweb_player.decoded_audio);
  avcodec_flush_buffers(laserweb_player.video_decoder);
  avcodec_flush_buffers(laserweb_player.audio_decoder);
  swr_free(&laserweb_player.audio_converter);
  av_channel_layout_uninit(&laserweb_player.audio_converter_layout);
  laserweb_player.audio_converter_format = AV_SAMPLE_FMT_NONE;
  laserweb_player.audio_converter_sample_rate = 0;
  laserweb_player.active_decoder = NULL;
  laserweb_player.active_event = LASERWEB_DVD_EVENT_YIELD;
  laserweb_player.current_event = LASERWEB_DVD_EVENT_YIELD;
  laserweb_player.drain = drain;
  laserweb_player.time_base_num = 0;
  laserweb_player.time_base_den = 0;
  laserweb_player.position_ms = position_ms;
}

int laserweb_dvd_player_seek(int position_ms) {
  AVStream *stream;
  int64_t timestamp;

  if (!laserweb_player.opened) return laserweb_fail(LASERWEB_DVD_ERROR_STATE);
  if (laserweb_player.error != LASERWEB_DVD_ERROR_NONE) {
    return -laserweb_player.error;
  }
  if (laserweb_player.duration_ms <= 0 || position_ms < 0 ||
      position_ms > laserweb_player.duration_ms) {
    return laserweb_fail(LASERWEB_DVD_ERROR_ARGUMENT);
  }
  /* dvdnav's searchable timeline is half-open; the UI's endpoint is EOF. */
  if (position_ms == laserweb_player.duration_ms) {
    laserweb_reset_decoding(position_ms, LASERWEB_DRAIN_DONE);
    return 0;
  }
  stream = laserweb_player.format->streams[laserweb_player.video_stream];
  timestamp = av_rescale_q(position_ms, (AVRational){1, 1000},
                           stream->time_base);
  if (av_seek_frame(laserweb_player.format, laserweb_player.video_stream,
                    timestamp, AVSEEK_FLAG_BACKWARD) < 0) {
    return laserweb_fail(LASERWEB_DVD_ERROR_SEEK);
  }

  laserweb_reset_decoding(position_ms, LASERWEB_DRAIN_NONE);
  return 0;
}

int laserweb_dvd_player_select_title(int title) {
  if (!laserweb_player.opened) return laserweb_fail(LASERWEB_DVD_ERROR_STATE);
  if (laserweb_player.error != LASERWEB_DVD_ERROR_NONE) {
    return -laserweb_player.error;
  }
  if (title < 1 || title > laserweb_player.title_count) {
    return laserweb_fail(LASERWEB_DVD_ERROR_ARGUMENT);
  }

  laserweb_release();
  laserweb_player.error = LASERWEB_DVD_ERROR_NONE;
  laserweb_player.video_frames = 0;
  laserweb_player.audio_frames = 0;
  return laserweb_dvd_player_open(title);
}

void laserweb_dvd_player_close(void) {
  laserweb_release();
  laserweb_player.error = LASERWEB_DVD_ERROR_NONE;
  laserweb_player.video_frames = 0;
  laserweb_player.audio_frames = 0;
}

int laserweb_dvd_player_error_code(void) { return laserweb_player.error; }
int laserweb_dvd_player_video_frame_count(void) {
  return laserweb_player.video_frames;
}
int laserweb_dvd_player_audio_frame_count(void) {
  return laserweb_player.audio_frames;
}
int laserweb_dvd_player_title_count(void) {
  return laserweb_player.opened ? laserweb_player.title_count : 0;
}
int laserweb_dvd_player_current_title(void) {
  return laserweb_player.opened ? laserweb_player.current_title : 0;
}
int laserweb_dvd_player_duration_ms(void) {
  return laserweb_player.opened ? laserweb_player.duration_ms : 0;
}
int laserweb_dvd_player_position_ms(void) {
  return laserweb_player.opened ? laserweb_player.position_ms : 0;
}

int laserweb_dvd_player_video_codec(void) {
  if (!laserweb_player.opened || laserweb_player.video_decoder == NULL) return 0;
  return laserweb_player.video_decoder->codec_id == AV_CODEC_ID_MPEG1VIDEO
             ? LASERWEB_DVD_VIDEO_CODEC_MPEG1
             : laserweb_player.video_decoder->codec_id == AV_CODEC_ID_MPEG2VIDEO
                   ? LASERWEB_DVD_VIDEO_CODEC_MPEG2
                   : 0;
}

int laserweb_dvd_player_audio_codec(void) {
  if (!laserweb_player.opened || laserweb_player.audio_decoder == NULL) return 0;
  switch (laserweb_player.audio_decoder->codec_id) {
    case AV_CODEC_ID_PCM_DVD: return LASERWEB_DVD_AUDIO_CODEC_PCM;
    case AV_CODEC_ID_AC3: return LASERWEB_DVD_AUDIO_CODEC_AC3;
    case AV_CODEC_ID_MP1: return LASERWEB_DVD_AUDIO_CODEC_MP1;
    case AV_CODEC_ID_MP2: return LASERWEB_DVD_AUDIO_CODEC_MP2;
    case AV_CODEC_ID_DTS: return LASERWEB_DVD_AUDIO_CODEC_DTS;
    default: return 0;
  }
}

static int laserweb_dvd_player_bitrate(AVCodecContext *decoder) {
  if (!laserweb_player.opened || decoder == NULL || decoder->bit_rate <= 0 ||
      decoder->bit_rate > INT_MAX) {
    return 0;
  }
  return (int)decoder->bit_rate;
}

int laserweb_dvd_player_video_coded_width(void) {
  return laserweb_player.opened && laserweb_player.video_decoder != NULL
             ? laserweb_player.video_decoder->width
             : 0;
}
int laserweb_dvd_player_video_coded_height(void) {
  return laserweb_player.opened && laserweb_player.video_decoder != NULL
             ? laserweb_player.video_decoder->height
             : 0;
}
int laserweb_dvd_player_video_bitrate(void) {
  return laserweb_dvd_player_bitrate(laserweb_player.video_decoder);
}
int laserweb_dvd_player_audio_stream_channels(void) {
  return laserweb_player.opened && laserweb_player.audio_decoder != NULL
             ? laserweb_player.audio_decoder->ch_layout.nb_channels
             : 0;
}
int laserweb_dvd_player_audio_stream_sample_rate(void) {
  return laserweb_player.opened && laserweb_player.audio_decoder != NULL
             ? laserweb_player.audio_decoder->sample_rate
             : 0;
}
int laserweb_dvd_player_audio_bitrate(void) {
  return laserweb_dvd_player_bitrate(laserweb_player.audio_decoder);
}

int laserweb_dvd_player_video_width(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_VIDEO
             ? laserweb_player.frame->width
             : 0;
}
int laserweb_dvd_player_video_height(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_VIDEO
             ? laserweb_player.frame->height
             : 0;
}
static AVRational laserweb_dvd_player_video_sample_aspect_ratio(void) {
  AVStream *stream;

  if (laserweb_player.current_event != LASERWEB_DVD_EVENT_VIDEO ||
      laserweb_player.format == NULL || laserweb_player.frame == NULL ||
      laserweb_player.video_stream < 0 ||
      laserweb_player.video_stream >= (int)laserweb_player.format->nb_streams) {
    return (AVRational){0, 1};
  }
  stream = laserweb_player.format->streams[laserweb_player.video_stream];
  if (stream == NULL) return (AVRational){0, 1};
  return av_guess_sample_aspect_ratio(laserweb_player.format, stream,
                                      laserweb_player.frame);
}
int laserweb_dvd_player_video_sar_num(void) {
  return laserweb_dvd_player_video_sample_aspect_ratio().num;
}
int laserweb_dvd_player_video_sar_den(void) {
  return laserweb_dvd_player_video_sample_aspect_ratio().den;
}
int laserweb_dvd_player_video_format(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_VIDEO
             ? laserweb_player.frame->format
             : -1;
}
uint32_t laserweb_dvd_player_video_plane_pointer(int plane) {
  if (laserweb_player.current_event != LASERWEB_DVD_EVENT_VIDEO || plane < 0 ||
      plane > 2) {
    return 0;
  }
  return (uint32_t)(uintptr_t)laserweb_player.frame->data[plane];
}
int laserweb_dvd_player_video_linesize(int plane) {
  if (laserweb_player.current_event != LASERWEB_DVD_EVENT_VIDEO || plane < 0 ||
      plane > 2) {
    return 0;
  }
  return laserweb_player.frame->linesize[plane];
}

int laserweb_dvd_player_audio_channels(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_AUDIO
             ? laserweb_player.frame->ch_layout.nb_channels
             : 0;
}
int laserweb_dvd_player_audio_sample_rate(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_AUDIO
             ? laserweb_player.frame->sample_rate
             : 0;
}
int laserweb_dvd_player_audio_format(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_AUDIO
             ? laserweb_player.frame->format
             : -1;
}
int laserweb_dvd_player_audio_samples(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_AUDIO
             ? laserweb_player.frame->nb_samples
             : 0;
}
uint32_t laserweb_dvd_player_audio_plane_pointer(int plane) {
  if (laserweb_player.current_event != LASERWEB_DVD_EVENT_AUDIO || plane < 0 ||
      plane >= laserweb_player.frame->ch_layout.nb_channels) {
    return 0;
  }
  return (uint32_t)(uintptr_t)laserweb_player.frame->extended_data[plane];
}

int64_t laserweb_dvd_player_frame_pts(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_YIELD
             ? AV_NOPTS_VALUE
             : laserweb_player.frame->pts;
}
int64_t laserweb_dvd_player_frame_duration(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_YIELD
             ? 0
             : laserweb_player.frame->duration;
}
int laserweb_dvd_player_time_base_num(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_YIELD
             ? 0
             : laserweb_player.time_base_num;
}
int laserweb_dvd_player_time_base_den(void) {
  return laserweb_player.current_event == LASERWEB_DVD_EVENT_YIELD
             ? 0
             : laserweb_player.time_base_den;
}
