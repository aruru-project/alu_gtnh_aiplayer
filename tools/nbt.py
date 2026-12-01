#!/usr/bin/env python3
"""Minimal NBT and Anvil region reading and writing (stdlib only), for building test worlds offline.

Tags are plain Python values wrapped where the type would be ambiguous: Byte, Short, Int, Long, Float, Double,
ByteArray, IntArray, String (str), List (a Python list with an element type), Compound (dict).
"""
import gzip
import io
import struct
import time
import zlib


class _Num:
    __slots__ = ("v",)

    def __init__(self, v):
        self.v = v

    def __repr__(self):
        return f"{type(self).__name__}({self.v!r})"

    def __eq__(self, other):
        return type(self) is type(other) and self.v == other.v


class Byte(_Num): pass
class Short(_Num): pass
class Int(_Num): pass
class Long(_Num): pass
class Float(_Num): pass
class Double(_Num): pass


class ByteArray(bytearray): pass


class IntArray(list): pass


class List(list):
    """A list tag; `kind` is the element tag id (10 compound, 8 string, ...)."""

    def __init__(self, items=(), kind=None):
        super().__init__(items)
        self.kind = kind


TAG = {Byte: 1, Short: 2, Int: 3, Long: 4, Float: 5, Double: 6, ByteArray: 7, str: 8, List: 9, dict: 10, IntArray: 11}
FMT = {1: ">b", 2: ">h", 3: ">i", 4: ">q", 5: ">f", 6: ">d"}
NUM = {1: Byte, 2: Short, 3: Int, 4: Long, 5: Float, 6: Double}


def _kind(v):
    if isinstance(v, dict):
        return 10
    for t, k in TAG.items():
        if type(v) is t:
            return k
    raise TypeError(f"not an NBT value: {v!r}")


def _read(buf, kind):
    if kind in FMT:
        f = FMT[kind]
        (v,) = struct.unpack(f, buf.read(struct.calcsize(f)))
        return NUM[kind](v)
    if kind == 7:
        (n,) = struct.unpack(">i", buf.read(4))
        return ByteArray(buf.read(n))
    if kind == 8:
        (n,) = struct.unpack(">H", buf.read(2))
        return buf.read(n).decode("utf-8", "surrogatepass")
    if kind == 9:
        (k,) = struct.unpack(">b", buf.read(1))
        (n,) = struct.unpack(">i", buf.read(4))
        return List([_read(buf, k) for _ in range(n)], k)
    if kind == 10:
        out = {}
        while True:
            (k,) = struct.unpack(">b", buf.read(1))
            if k == 0:
                return out
            (n,) = struct.unpack(">H", buf.read(2))
            name = buf.read(n).decode("utf-8", "surrogatepass")
            out[name] = _read(buf, k)
    if kind == 11:
        (n,) = struct.unpack(">i", buf.read(4))
        return IntArray(struct.unpack(f">{n}i", buf.read(4 * n)))
    raise ValueError(f"unknown tag {kind}")


def _write(buf, v):
    kind = _kind(v)
    if kind in FMT:
        buf.write(struct.pack(FMT[kind], v.v))
    elif kind == 7:
        buf.write(struct.pack(">i", len(v)) + bytes(v))
    elif kind == 8:
        b = v.encode("utf-8", "surrogatepass")
        buf.write(struct.pack(">H", len(b)) + b)
    elif kind == 9:
        k = v.kind if v.kind is not None else (_kind(v[0]) if v else 1)
        buf.write(struct.pack(">bi", k, len(v)))
        for x in v:
            _write(buf, x)
    elif kind == 10:
        for name, x in v.items():
            b = name.encode("utf-8", "surrogatepass")
            buf.write(struct.pack(">bH", _kind(x), len(b)) + b)
            _write(buf, x)
        buf.write(b"\x00")
    elif kind == 11:
        buf.write(struct.pack(f">i{len(v)}i", len(v), *v))


def loads(data):
    """A root compound from uncompressed bytes."""
    buf = io.BytesIO(data)
    (k,) = struct.unpack(">b", buf.read(1))
    assert k == 10, "root is not a compound"
    (n,) = struct.unpack(">H", buf.read(2))
    buf.read(n)
    return _read(buf, 10)


def dumps(root, name=""):
    buf = io.BytesIO()
    b = name.encode("utf-8")
    buf.write(struct.pack(">bH", 10, len(b)) + b)
    _write(buf, root)
    return buf.getvalue()


def read_file(path):
    """level.dat and the like: gzip-compressed."""
    with open(path, "rb") as fh:
        data = fh.read()
    return loads(gzip.decompress(data) if data[:2] == b"\x1f\x8b" else data)


def write_file(path, root):
    with open(path, "wb") as fh:
        fh.write(gzip.compress(dumps(root)))


def read_region(path):
    """{(local x, local z): chunk root} of a region file."""
    with open(path, "rb") as fh:
        data = fh.read()
    out = {}
    for i in range(1024):
        (loc,) = struct.unpack(">I", data[4 * i: 4 * i + 4])
        if loc == 0:
            continue
        off = (loc >> 8) * 4096
        (n,) = struct.unpack(">I", data[off: off + 4])
        comp = data[off + 4]
        raw = data[off + 5: off + 4 + n]
        out[(i % 32, i // 32)] = loads(zlib.decompress(raw) if comp == 2 else gzip.decompress(raw))
    return out


def write_region(path, chunks):
    """Writes a whole region file from {(local x, local z): chunk root}."""
    header = bytearray(8192)
    body = bytearray()
    sector = 2
    now = int(time.time())
    for (x, z), root in sorted(chunks.items()):
        raw = zlib.compress(dumps(root))
        blob = struct.pack(">IB", len(raw) + 1, 2) + raw
        blob += b"\x00" * (-len(blob) % 4096)
        n = len(blob) // 4096
        i = x + 32 * z
        struct.pack_into(">I", header, 4 * i, (sector << 8) | n)
        struct.pack_into(">I", header, 4096 + 4 * i, now)
        body += blob
        sector += n
    with open(path, "wb") as fh:
        fh.write(header + body)
