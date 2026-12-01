"""Extract the original PNG backgrounds from Z.A.T.O.'s RPA-3.0 archive."""

import argparse
from io import BytesIO
from pathlib import Path, PurePosixPath, PureWindowsPath
import pickle
import pickletools
from tempfile import NamedTemporaryFile
import zlib

from PIL import Image


DEFAULT_OUTPUT = Path(__file__).resolve().parents[1] / "outputs" / "游戏背景"
BG_FOLDER = PurePosixPath("images/bgs")
MAX_INDEX_SIZE = 4 * 1024 * 1024
MAX_PNG_SIZE = 64 * 1024 * 1024
# Only data-container and scalar opcodes occurring in the game's image index.
INDEX_OPCODES = frozenset("""
    PROTO FRAME EMPTY_DICT MARK MEMOIZE BININT SHORT_BINUNICODE EMPTY_LIST
    TUPLE3 APPEND BINGET SHORT_BINBYTES SETITEMS STOP
""".split())


class DataIndex(pickle.Unpickler):
    def find_class(self, module, name):
        raise ValueError("归档索引引用了外部对象")


def read_index(source):
    header = source.readline(64).split()
    if len(header) != 3 or header[0] != b"RPA-3.0":
        raise ValueError("需要 Z.A.T.O. 的 RPA-3.0 格式 images.rpa")
    index_offset = int(header[1], 16)
    key = int(header[2], 16)
    if index_offset < source.tell():
        raise ValueError("归档索引位置无效")
    source.seek(index_offset)
    compressed = source.read(MAX_INDEX_SIZE + 1)
    if len(compressed) > MAX_INDEX_SIZE:
        raise ValueError("归档索引过大")
    decoder = zlib.decompressobj()
    raw = decoder.decompress(compressed, MAX_INDEX_SIZE + 1)
    if len(raw) > MAX_INDEX_SIZE or not decoder.eof or decoder.unused_data:
        raise ValueError("归档索引无效或超出读取上限")
    if any(op.name not in INDEX_OPCODES for op, _, _ in pickletools.genops(raw)):
        raise ValueError("归档索引包含不支持的指令")
    index = DataIndex(BytesIO(raw)).load()
    if not isinstance(index, dict):
        raise ValueError("归档索引结构无效")
    return index, index_offset, key


def read_png(source, blocks, key, index_offset):
    data = bytearray()
    for encoded_offset, encoded_size, prefix in blocks:
        offset = encoded_offset ^ key
        size = encoded_size ^ key
        if not isinstance(prefix, bytes) or not (0 <= offset <= offset + size <= index_offset):
            raise ValueError("图片数据范围无效")
        if len(data) + len(prefix) + size > MAX_PNG_SIZE:
            raise ValueError("图片文件超出读取上限")
        source.seek(offset)
        chunk = source.read(size)
        if len(chunk) != size:
            raise ValueError("图片数据不完整")
        data.extend(prefix)
        data.extend(chunk)
    with Image.open(BytesIO(data)) as img:
        if img.format != "PNG":
            raise ValueError("图片格式与扩展名不符")
        img.verify()
    return data


def save_png(dest, data):
    # Verify a complete temporary file before replacing an existing extraction.
    stream = NamedTemporaryFile(dir=dest.parent, delete=False)
    temp = Path(stream.name)
    try:
        with stream:
            stream.write(data)
        with Image.open(temp) as img:
            img.load()
        temp.replace(dest)
    finally:
        temp.unlink(missing_ok=True)


def extract(archive, output):
    output = output.resolve()
    count = total_size = 0
    with archive.open("rb") as source:
        index, index_offset, key = read_index(source)
        for name, blocks in index.items():
            member = PurePosixPath(name)
            if member.parent != BG_FOLDER or member.suffix.lower() != ".png":
                continue
            dest = output / member.name
            if (any(c in member.name for c in '<>:"/\\|?*') or
                    PureWindowsPath(member.name).is_reserved() or dest.resolve().parent != output):
                raise ValueError(f"图片路径无效：{name}")
            data = read_png(source, blocks, key, index_offset)
            output.mkdir(parents=True, exist_ok=True)
            save_png(dest, data)
            count += 1
            total_size += len(data)
    if count == 0:
        raise ValueError("归档没有 images/bgs/ 下的 PNG 背景")
    return count, total_size


def main():
    parser = argparse.ArgumentParser(description="从 Z.A.T.O. 的 images.rpa 提取并验证场景背景。")
    parser.add_argument("archive", type=Path, metavar="images.rpa", help="游戏 game 目录内的 images.rpa")
    parser.add_argument("-o", "--output", type=Path, default=DEFAULT_OUTPUT, help="目标目录（默认项目内的 outputs/游戏背景）")
    args = parser.parse_args()
    try:
        count, total_size = extract(args.archive, args.output)
    except (OSError, ValueError, TypeError, KeyError, EOFError, pickle.UnpicklingError, zlib.error) as error:
        parser.exit(1, f"提取失败：{error}\n")
    print(f"已验证并提取 {count} 张背景（{total_size:,} 字节）至 {args.output.resolve()}")


if __name__ == "__main__":
    main()
