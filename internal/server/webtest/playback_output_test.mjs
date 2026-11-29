import assert from 'node:assert/strict';
import test from 'node:test';
import {playbackOutputPreferences, bundledAudioCandidates, selectBundledPlayback,
  validBundledAudioFormat} from '../web/playback-output.js';

const stereo = {sampleRate: 48000, channels: 2, channelLayoutMask: 3};
const codec = 'hev1.2.4.H153.90';

test('bundled A/V is the default while explicit output and decoder overrides survive', () => {
  assert.deepEqual(playbackOutputPreferences('', {managedMediaSource: true}),
    {videoDecoder: 'auto', nativeVideo: true, bundled: true, bundledH264: true, opusOnly: false});
  assert.equal(playbackOutputPreferences('?videoOutput=bundled').bundled, true);
  assert.deepEqual(playbackOutputPreferences('?videoOutput=frames', {managedMediaSource: true}),
    {videoDecoder: 'auto', nativeVideo: true, bundled: false, bundledH264: false, opusOnly: false});
  assert.equal(playbackOutputPreferences('?videoOutput=canvas').nativeVideo, false);
  assert.equal(playbackOutputPreferences('?videoOutput=canvas').bundled, false);
  assert.equal(playbackOutputPreferences('?videoDecoder=software&videoOutput=bundled').bundled, false);
});
test('audio selection prefers PCM and limits live Opus encoding to 48 kHz', () => {
  assert.deepEqual(bundledAudioCandidates(stereo, {opusAvailable: true}), ['fpcm', 'opus']);
  assert.deepEqual(bundledAudioCandidates({...stereo, sampleRate: 44100}, {opusAvailable: true}), ['fpcm']);
  assert.deepEqual(bundledAudioCandidates({...stereo, sampleRate: 96000}, {opusAvailable: true}), []);
  assert.deepEqual(bundledAudioCandidates(stereo, {opusAvailable: true, opusOnly: true}), ['opus']);
  assert.deepEqual(bundledAudioCandidates(stereo), ['fpcm']);
});
test('only the supported mono, stereo and 5.1 layouts enter the stereo muxer', () => {
  for (const [channels, channelLayoutMask] of [[1, 4], [2, 3], [6, 0x60f], [6, 0x3f]])
    assert.deepEqual(bundledAudioCandidates({...stereo, channels, channelLayoutMask}), ['fpcm']);
  for (const format of [null, {...stereo, channels: 8, channelLayoutMask: 0x63f}, {...stereo, channelLayoutMask: 4}])
    assert.deepEqual(bundledAudioCandidates(format, {opusAvailable: true}), []);
  assert.equal(validBundledAudioFormat({...stereo, sampleRate: Infinity}), false);
});
test('the browser must accept both tracks with the original HEVC profile and level', () => {
  const probes = [];
  const result = selectBundledPlayback({codec, audioFormat: stereo, opusAvailable: true,
    available: mime => {probes.push(mime); return mime === 'video/mp4; codecs="hvc1.2.4.H153.90,opus"';}});
  assert.deepEqual(result, {audio: 'opus', videoCodec: 'hvc1.2.4.H153.90', mimeType: 'video/mp4; codecs="hvc1.2.4.H153.90,opus"'});
  assert.equal(probes.length, 4);
});
test('unsupported source formats and browser combinations select decoded frames', () => {
  for (const options of [{audioFormat: {...stereo, sampleRate: 96000}}, {codec: null}, {opusAvailable: false, opusOnly: true}]) {
    const result = selectBundledPlayback({codec, audioFormat: stereo, available: () => true, ...options});
    assert.equal(result.audio, 'frames'); assert.equal(result.mimeType, null);
  }
  assert.equal(selectBundledPlayback({codec, audioFormat: stereo}).audio, 'frames');
});
test('plain Media Source (Chromium) decodes H.264 as frames unless bundled output is asked for', () => {
  assert.equal(playbackOutputPreferences('', {managedMediaSource: false}).bundled, true);
  assert.equal(playbackOutputPreferences('', {managedMediaSource: false}).bundledH264, false);
  assert.equal(playbackOutputPreferences('?videoOutput=bundled', {managedMediaSource: false}).bundledH264, true);
  assert.equal(playbackOutputPreferences('?videoDecoder=software&videoOutput=bundled').bundledH264, false);
  const avc = 'avc1.640029';
  assert.equal(selectBundledPlayback({codec: avc, audioFormat: stereo, h264: false, available: () => true}).audio, 'frames');
  assert.equal(selectBundledPlayback({codec: avc, audioFormat: stereo, available: () => true}).audio, 'fpcm');
  assert.equal(selectBundledPlayback({codec, audioFormat: stereo, h264: false, available: () => true}).audio, 'fpcm',
    'HEVC keeps bundled output');
});
