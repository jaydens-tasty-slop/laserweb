#!/usr/bin/env python3
"""Generate synthetic flash/pulse media for the local native A/V experiment."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]


def codec_string(data, codec):
    kind = b"hvcC" if codec == "hevc" else b"avcC"
    index = data.index(kind)
    if codec == "h264":
        return "avc1." + data[index + 5:index + 8].hex()
    profile = data[index + 5]
    compatibility = int.from_bytes(data[index + 6:index + 10], "big")
    compatibility = int(f"{compatibility:032b}"[::-1], 2)
    constraints = list(data[index + 10:index + 16])
    while constraints and constraints[-1] == 0:
        constraints.pop()
    suffix = ".".join(f"{value:02X}" for value in constraints)
    return (f"hvc1.{['', 'A', 'B', 'C'][profile >> 6]}{profile & 31}."
            f"{compatibility:X}.{'H' if profile & 32 else 'L'}{data[index + 16]}"
            + ("." + suffix if suffix else ""))


def generate(destination, codec, rate, seconds):
    name = f"{codec}-{rate}"
    path = destination / f"{name}-aac.mp4"
    dimensions = "3840x2160" if codec == "hevc" else "1920x1080"
    video_filter = "drawbox=color=white:t=fill:enable='lt(mod(t,1),0.1)'"
    pulse = "if(lt(mod(t\\,1)\\,0.1)\\,0.15*sin(2*PI*880*t)\\,0)"
    command = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", f"testsrc2=size={dimensions}:rate={rate}",
        "-f", "lavfi", "-i", f"aevalsrc={pulse}|{pulse}:s=48000:c=stereo",
        "-t", str(seconds), "-map", "0:v", "-map", "1:a", "-vf", video_filter,
    ]
    if codec == "hevc":
        command += ["-c:v", "libx265", "-preset", "ultrafast", "-crf", "30",
                    "-pix_fmt", "yuv420p10le", "-x265-params",
                    "pools=4:frame-threads=2:log-level=error:high-tier=1:level-idc=5.1:aud=1:repeat-headers=1",
                    "-color_primaries", "bt2020", "-color_trc", "bt2020-10", "-colorspace", "bt2020nc",
                    "-tag:v", "hvc1"]
    else:
        command += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p"]
    fragment = ["-movflags", "+empty_moov+default_base_moof+frag_keyframe+negative_cts_offsets",
                "-frag_duration", "250000"]
    command += ["-g", str(rate), "-bf", "2", "-c:a", "aac", "-b:a", "128k", *fragment, str(path)]
    subprocess.run(command, check=True)
    opus = destination / f"{name}-opus.mp4"
    subprocess.run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(path),
        "-map", "0:v", "-map", "0:a", "-c:v", "copy", "-c:a", "libopus",
        "-b:a", "128k", "-strict", "-2", *fragment, str(opus),
    ], check=True)
    entries = {}
    video_codec = codec_string(path.read_bytes(), codec)
    for audio, target in (("aac", path), ("opus", opus)):
        metadata = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-show_entries",
            "stream=codec_name,codec_type,width,height,sample_rate,channels,start_time,duration,r_frame_rate",
            "-of", "json", str(target),
        ], text=True))
        entries[f"{name}-{audio}"] = {
            "file": target.name, "mimeType": f'video/mp4; codecs="{video_codec}, {"mp4a.40.2" if audio == "aac" else "opus"}"',
            "seconds": seconds, "rate": rate, "bytes": target.stat().st_size,
            "streams": metadata["streams"],
        }
    return entries


def remux_audio(destination, source_entry, audio):
    """Copy synthetic video, changing only audio for native playback comparisons."""
    encoder, sample_entry = {"ac3": ("ac3", "ac-3"), "pcm": ("pcm_s16le", "ipcm"),
                             "fpcm": ("pcm_f32le", "fpcm")}[audio]
    source = destination / source_entry["file"]
    target = destination / source.name.replace("-aac.mp4", f"-{audio}.mp4")
    command = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(source),
               "-map", "0:v", "-map", "0:a", "-c:v", "copy", "-c:a", encoder]
    if audio == "ac3":
        command += ["-b:a", "192k"]
    command += ["-movflags", "+empty_moov+delay_moov+default_base_moof+frag_keyframe+negative_cts_offsets",
                "-frag_duration", "250000", str(target)]
    subprocess.run(command, check=True)
    metadata = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries",
        "stream=codec_name,codec_type,width,height,sample_rate,channels,start_time,duration,r_frame_rate",
        "-of", "json", str(target),
    ], text=True))
    video_type = source_entry["mimeType"].split('"')[1].split(',')[0]
    return {"file": target.name, "mimeType": f'video/mp4; codecs="{video_type}, {sample_entry}"',
            "seconds": source_entry["seconds"], "rate": source_entry["rate"],
            "bytes": target.stat().st_size, "streams": metadata["streams"]}


def create_disc(destination, codec, rate, seconds):
    """Author a clear BDMV image from the same moving synthetic video."""
    name = f"{codec}-{rate}"
    source = destination / f"{name}-aac.mp4"
    target = destination / f"{name}.iso"
    if target.exists():
        raise SystemExit(f"Disc fixture already exists: {target}")
    with tempfile.TemporaryDirectory(prefix="laserweb-browser-disc-") as state:
        temporary = Path(state)
        video = temporary / ("video.265" if codec == "hevc" else "video.264")
        audio = temporary / "audio.ac3"
        meta = temporary / "disc.meta"
        subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(source),
            "-map", "0:v", "-c:v", "copy", "-an", "-bsf:v",
            "hevc_mp4toannexb" if codec == "hevc" else "h264_mp4toannexb",
            "-f", "hevc" if codec == "hevc" else "h264", str(video),
        ], check=True)
        subprocess.run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(source),
            "-map", "0:a", "-vn", "-c:a", "ac3", "-ac", "6", "-b:a", "448k",
            "-t", str(seconds), str(audio),
        ], check=True)
        meta.write_text(
            "MUXOPT --blu-ray --constant-iso-hdr --no-asyncio "
            "--label=LASERWEB_BROWSER_AV_TEST --custom-chapters=00:00:00.000\n"
            f"{'V_MPEGH/ISO/HEVC' if codec == 'hevc' else 'V_MPEG4/ISO/AVC'}, "
            f"{video}, fps={rate}, insertSEI, contSPS, lang=und\n"
            f"A_AC3, {audio}, lang=eng, default\n"
        )
        # Do not overwrite an existing image while a fake-drive server uses it.
        candidate = temporary / "disc.iso"
        subprocess.run(["tsmuxer", str(meta), str(candidate)], check=True)
        target.write_bytes(candidate.read_bytes())
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / "bin/browser-playback")
    parser.add_argument("--seconds", type=int, default=10)
    parser.add_argument("--discs", action="store_true", help="also author clear BDMV images (requires tsMuxer)")
    parser.add_argument("--remux-audio", choices=("ac3", "pcm", "fpcm"), nargs="+",
                        help="add audio variants to existing synthetic AAC fixtures without encoding video again")
    args = parser.parse_args()
    if args.seconds < 8:
        parser.error("at least eight seconds are required for pause/seek validation")
    args.output.mkdir(parents=True, exist_ok=True)
    if args.remux_audio:
        manifest_path = args.output / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        for name, entry in list(manifest.items()):
            if not name.endswith("-aac"):
                continue
            for audio in args.remux_audio:
                manifest[name.removesuffix("-aac") + "-" + audio] = remux_audio(args.output, entry, audio)
        manifest_path.write_text(json.dumps(manifest, indent=2) + "\n")
        print(manifest_path, flush=True)
        return
    manifest = {}
    for codec, rate in (("h264", 24), ("hevc", 24), ("hevc", 60)):
        print(f"Generating {codec} {rate} FPS", flush=True)
        manifest.update(generate(args.output, codec, rate, args.seconds))
        if args.discs:
            create_disc(args.output, codec, rate, args.seconds)
        (args.output / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(args.output / "manifest.json", flush=True)


if __name__ == "__main__":
    main()
