"""Bundle the local photo tool. Requires only the Python standard library."""
import base64
import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def person_segmenter(src):
    assets = src / "assets/people"
    source = (src / "people.js").read_text(encoding="utf-8")
    parts = {
        "PEOPLE_TF": (assets / "tf.min.js").read_text(encoding="utf-8"),
        "PEOPLE_WASM_JS": (assets / "tf-backend-wasm.min.js").read_text(encoding="utf-8"),
        "PEOPLE_WASM_BINARY": json.dumps(base64.b64encode((assets / "tfjs-backend-wasm-simd.wasm").read_bytes()).decode("ascii")),
        "PEOPLE_GRAPH": (assets / "model-stride8.json").read_text(encoding="utf-8").strip(),
        "PEOPLE_WEIGHTS": json.dumps(base64.b64encode((assets / "group1-shard1of1.bin").read_bytes()).decode("ascii")),
    }
    for key, value in parts.items():
        marker = f"/*__{key}__*/"
        if source.count(marker) != 1:
            raise ValueError(f"Expected one {key} placeholder")
        source = source.replace(marker, value)
    # A literal end tag in a vendored JS string must not end the HTML data block.
    return source.replace("</script", "<\\/script")


def main():
    src = ROOT / "src"
    html = (src / "ui.html").read_text(encoding="utf-8")
    photo = base64.b64encode((src / "assets/courtyard.jpg").read_bytes()).decode("ascii")
    font = base64.b64encode((src / "assets/fusion-pixel-zh-hans.woff2").read_bytes()).decode("ascii")
    sections = {
        "FONT": font,
        "FONT_NOTICES": (src / "assets/FONT-NOTICES.txt").read_text(encoding="utf-8"),
        "ENGINE": (src / "engine.js").read_text(encoding="utf-8"),
        "PEOPLE": person_segmenter(src),
        "PEOPLE_LOADER": (src / "people-loader.js").read_text(encoding="utf-8"),
        "PEOPLE_NOTICES": (src / "assets/people/NOTICES.txt").read_text(encoding="utf-8"),
        "MASK_EDITOR": (src / "mask-editor.js").read_text(encoding="utf-8"),
        "PROFILES": (src / "profiles.js").read_text(encoding="utf-8"),
        "DEMO": "const DEMO_URL = " + json.dumps("data:image/jpeg;base64," + photo) + ";",
    }
    for name, value in sections.items():
        marker = f"/*__{name}__*/"
        if html.count(marker) != 1:
            raise ValueError(f"Expected one {name} placeholder")
        html = html.replace(marker, value)
    for output in (ROOT / "outputs/ZATO-风景显影室.html", ROOT / "docs/index.html"):
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(html, encoding="utf-8", newline="\n")
        print(output)


if __name__ == "__main__":
    main()
