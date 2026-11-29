# Generated recovery fixture

`recovery-leading.h264` is a 1,396-byte Annex-B H.264 stream containing 26
access units of limited-range black 1280x720 video at 24 fps. It contains no
third-party audiovisual input.

It is an exact cut beginning at access unit 22 of the generated fixture
`../../fixtures/ffmpeg-h264-open-gop-recovery.h264`. Its first access unit has
NAL types AUD/SPS/PPS/SEI/non-IDR slice (`9,7,8,6,1`). The slice is intra and
the SEI has `recovery_frame_cnt=0`, `exact_match_flag=1`, and
`broken_link_flag=0`. The following two pictures are open-GOP leading pictures.

The source SHA-256 is
`40aff65e2a3bba76427414344af5311e29fb9861566e768d367c9077534278d7`.
The cut SHA-256 is
`c487fc85d3f0aad18079fa4846894910bb9849e8a9aeada3a00b8b15bcb20a2e`.
Reproduce and verify the cut with `node ../generate_fixture.mjs verify` from
this directory, or with the command shown in the parent README.

LASERWEB's contributors dedicate this LASERWEB-authored synthetic input
pattern, resulting fixture, and derivation recipe to the public domain under
[CC0-1.0](https://creativecommons.org/publicdomain/zero/1.0/). This statement
does not make any representation about codec patents or other rights unrelated
to copyright.
