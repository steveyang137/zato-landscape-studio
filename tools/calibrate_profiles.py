"""Calibrate Z.A.T.O. scene profiles from the PNGs produced by extract_backgrounds.py.

Dependencies used for the shipped data:
    Pillow==11.1.0 numpy==1.26.4 scipy==1.15.1 scikit-learn==1.6.1

Each listed scene contributes the same 964 x 387 opaque pixels. Coordinates
are [158, 1122) horizontally and [101, 488) vertically on the original 1280 x
720 canvas. Brightness is Rec.709 luma on the 8-bit sRGB channel values.

The raw pixels determine the overview palette, seven luminance percentiles,
and fractions of exact black and white. A Gaussian low-pass (sigma 1.4 px,
reflect boundary, radius 6 px) determines the 33 equally spaced percentiles
used for tone transfer. The same low-pass brightness assigns each original
pixel to one of 32 eight-level bands. Only samples with local gradient
magnitude below 8 brightness units per pixel contribute to the ink tables.
Each band contains up to 17 observed RGB representatives and their empirical
cluster probabilities. Empty bands use the nearest populated band.
"""

import argparse
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile

# Fixed reduction order keeps weighted k-means repeatable with the versions above.
os.environ["OMP_NUM_THREADS"] = "1"
os.environ["OPENBLAS_NUM_THREADS"] = "1"

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter
from sklearn.cluster import KMeans


ROOT = Path(__file__).resolve().parents[1]
SCENE_CROP = (158, 101, 1122, 488)
LUMA = np.array([0.2126, 0.7152, 0.0722])
REPORT_PERCENTILES = [2, 10, 25, 50, 75, 90, 98]
SCENES = {
    "frost": ("冰蓝雪街", ["blocks", "sch_back", "roofs", "sch_street", "street"]),
    "lilac": ("淡紫街区", ["street2", "dvory", "barracks day"]),
    "amber": ("琥珀盛夏", ["garagessummer", "skysummer"]),
    "night": ("蓝黑夜景", ["roofsnight", "streetnightedit", "school_night"]),
    "sunset": ("绯红落日", ["sunrise2"]),
    "green": ("青绿灯影", ["streetlightg", "sch_corridor", "sch_window"]),
}


def read_scene(path):
    with Image.open(path) as image:
        if image.size != (1280, 720):
            raise ValueError(f"{path.name} 的分辨率应为 1280 × 720")
        interior = np.asarray(image.crop(SCENE_CROP).convert("RGBA"))
    if not (interior[:, :, 3] == 255).all():
        raise ValueError(f"{path.name} 的采样区包含透明像素")
    return interior[:, :, :3]


def pack_rgb(pixels):
    rgb = pixels.astype(np.uint32)
    return (rgb[..., 0] * 256 + rgb[..., 1]) * 256 + rgb[..., 2]


def unpack_rgb(packed):
    channels = [packed >> 16, (packed >> 8) & 255, packed & 255]
    return np.column_stack(channels).astype(np.float64)


def representative_colors(colors, counts, limit):
    """Assign each weighted RGB cluster its nearest actual member and mass."""
    if len(colors) <= limit:
        return list(zip(colors, counts / counts.sum()))
    model = KMeans(n_clusters=limit, random_state=295, n_init=4)
    model.fit(colors, sample_weight=counts)
    total = counts.sum()
    representatives = []
    for index, center in enumerate(model.cluster_centers_):
        mask = model.labels_ == index
        members = colors[mask]
        distances = np.square(members - center).sum(axis=1)
        representatives.append((members[distances.argmin()], counts[mask].sum() / total))
    return representatives


def sample_local_colors(frames):
    smoothed_samples, color_samples = [], []
    for frame in frames:
        brightness = frame @ LUMA.astype(np.float32)
        smoothed = gaussian_filter(brightness, sigma=1.4, mode="reflect", truncate=4.0)
        smoothed_samples.append(smoothed.ravel())
        grad_y, grad_x = np.gradient(smoothed)
        eligible = np.hypot(grad_x, grad_y) < 8.0
        bands = np.minimum(31, (smoothed // 8).astype(np.uint32))
        rgb = pack_rgb(frame)
        color_samples.append((bands[eligible] << 24) | rgb[eligible])

    packed, counts = np.unique(np.concatenate(color_samples), return_counts=True)
    bands = packed >> 24
    colors = unpack_rgb(packed & 0xFFFFFF)
    tables = {}
    for band in np.unique(bands):
        selected = bands == band
        points = representative_colors(colors[selected], counts[selected], limit=17)
        points.sort(key=lambda point: point[0] @ LUMA)
        tables[band] = [
            color.astype(int).tolist() + [round(float(mass), 6)]
            for color, mass in points
        ]
    if not tables:
        raise ValueError("采样区内没有可用于校准颜色的平缓区域")
    # Keep Python ints for distance arithmetic with unsigned NumPy band indices.
    populated = sorted(int(band) for band in tables)
    ink = [tables[min(populated, key=lambda other: abs(band - other))] for band in range(32)]
    percentiles = np.linspace(0, 100, 33)
    quantiles = np.percentile(np.concatenate(smoothed_samples), percentiles)
    return ink, np.round(quantiles, 2).tolist()


def calibrate(source, label, stems):
    names = [stem + ".png" for stem in stems]
    frames = [read_scene(source / name) for name in names]
    pixels = np.concatenate(frames, axis=0)
    packed, counts = np.unique(pack_rgb(pixels), return_counts=True)
    colors = unpack_rgb(packed)
    representatives = representative_colors(colors, counts, limit=16)
    palette = sorted((color.astype(int).tolist() for color, _ in representatives),
                     key=lambda color: color @ LUMA)
    raw_quantiles = np.percentile(pixels @ LUMA, REPORT_PERCENTILES)
    ink, quantiles = sample_local_colors(frames)
    return {
        "label": label,
        "sources": names,
        "palette": palette,
        "luma": np.rint(raw_quantiles).astype(int).tolist(),
        "inkByTone": ink,
        "quantiles": quantiles,
        "pBlack": round(float(counts[packed == 0].sum() / counts.sum()), 4),
        "pWhite": round(float(counts[packed == 0xFFFFFF].sum() / counts.sum()), 4),
    }


def save_profiles(path, profiles):
    # A generation error leaves the most recent complete profile file in place.
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = NamedTemporaryFile(dir=path.parent, mode="w", encoding="utf-8",
                                newline="\n", delete=False)
    temporary = Path(handle.name)
    try:
        with handle:
            handle.write("globalThis.ZatoProfiles = {\n")
            for index, (name, profile) in enumerate(profiles.items()):
                if index:
                    handle.write(",\n")
                handle.write(f"  {json.dumps(name)}: ")
                json.dump(profile, handle, ensure_ascii=False, separators=(",", ":"))
            handle.write("\n};\n")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description="从提取的原版背景重新校准风景预设。")
    parser.add_argument("--input", type=Path, default=ROOT / "outputs" / "游戏背景",
                        help="包含已提取 PNG 的目录（默认 outputs/游戏背景）")
    parser.add_argument("--output", type=Path, default=ROOT / "src" / "profiles.js",
                        help="生成的 JavaScript 文件（默认 src/profiles.js）")
    args = parser.parse_args()
    try:
        profiles = {name: calibrate(args.input, label, stems)
                    for name, (label, stems) in SCENES.items()}
        save_profiles(args.output, profiles)
    except (OSError, ValueError) as error:
        parser.exit(1, f"校准失败：{error}\n")
    print(f"已生成 {len(profiles)} 套预设：{args.output}")


if __name__ == "__main__":
    main()
