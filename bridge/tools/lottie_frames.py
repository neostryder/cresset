"""Renders a Lottie animation (a Discord sticker) to numbered PNG frames, which ffmpeg then turns into a GIF.

usage: lottie_frames.py <lottie.json> <output-dir> [size] [max-fps] [max-frames]

Prints one line of JSON: the frame count and the frame rate the frames should be played at. Frames keep their transparency.
"""
import json
import sys
from pathlib import Path

from rlottie_python import LottieAnimation


def main() -> None:
    source, out_dir = Path(sys.argv[1]), Path(sys.argv[2])
    size = int(sys.argv[3]) if len(sys.argv) > 3 else 320
    max_fps = float(sys.argv[4]) if len(sys.argv) > 4 else 20
    max_frames = int(sys.argv[5]) if len(sys.argv) > 5 else 100

    animation = LottieAnimation.from_file(str(source))
    total = animation.lottie_animation_get_totalframe()
    source_fps = animation.lottie_animation_get_framerate() or 30
    width, height = animation.lottie_animation_get_size()
    scale = size / max(width, height, 1)
    out_w, out_h = max(1, round(width * scale)), max(1, round(height * scale))

    # Keep every Nth source frame so the result plays at no more than max_fps and stays under max_frames.
    step = max(1, round(source_fps / max_fps))
    while total / step > max_frames:
        step += 1
    out_dir.mkdir(parents=True, exist_ok=True)
    count = 0
    for index in range(0, total, step):
        frame = animation.render_pillow_frame(frame_num=index, width=out_w, height=out_h)
        frame.save(out_dir / f"f{count:04d}.png")
        count += 1
    print(json.dumps({"frames": count, "fps": round(source_fps / step, 2)}))


if __name__ == "__main__":
    main()
