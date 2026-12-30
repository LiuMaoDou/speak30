"""Publish one pre-extracted, trusted and verified course revision into an empty directory."""

from pathlib import Path
import argparse, hashlib, json, os, re, shutil, sys, tempfile, subprocess

p = argparse.ArgumentParser(description=__doc__)
p.add_argument("source", type=Path)
p.add_argument("destination", type=Path)
p.add_argument("--require-audio", action="store_true")
args = p.parse_args()
src = args.source.resolve()
dst = args.destination.resolve()
allowed = {f"{l}-{i:02}" for l in ["zh", "en"] for i in range(1, 31)}
rows = json.loads((src / "catalog.json").read_text())
if len(rows) != 60 or {r["id"] for r in rows} != allowed:
    sys.exit("invalid catalog")
paths = ["catalog.json"]
for row in rows:
    cid = row["id"]
    p = f"courses/{cid}.json"
    d = json.loads((src / p).read_text())
    if any(d.get(k) != v for k, v in row.items()):
        sys.exit(f"catalog mismatch: {cid}")
    paths.append(p)
    if d.get("duration"):
        paths.append(f"media/{cid}.mp3")
    for j, t in enumerate(d["focus"], 1):
        if t.get("track"):
            paths.append(f"media/{cid}-s{j}.mp3")
    for kind, keys in (
        ("words", d.get("pronunciations", {}).values()),
        (
            "sentences",
            [
                item["track"]
                for seg in d["segments"]
                for item in seg.get("sentences", [])
            ],
        ),
    ):
        for key in keys:
            if not re.fullmatch("[a-f0-9]{16}", key):
                sys.exit(f"bad drill key: {cid}")
            paths.append(f"{kind}/{key}.mp3")
paths = list(dict.fromkeys(paths))
dst.parent.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(dir=dst.parent) as tmp:
    staging = Path(tmp) / "release"
    staging.mkdir()
    for p in paths:
        f = src / p
        if not f.resolve().is_relative_to(src) or not f.is_file():
            sys.exit(f"bad file: {p}")
        (staging / p).parent.mkdir(exist_ok=True)
        shutil.copyfile(f, staging / p)
    subprocess.run(
        [sys.executable, str(Path(__file__).with_name("manage.py")), "check"]
        + (["--require-audio"] if args.require_audio else []),
        env={**os.environ, "CONTENT": str(staging), "DATA": tmp},
        check=True,
    )
    if dst.exists():
        if all(
            (dst / p).is_file()
            and hashlib.sha256((dst / p).read_bytes()).digest()
            == hashlib.sha256((staging / p).read_bytes()).digest()
            for p in paths
        ):
            print("same version already imported")
        else:
            sys.exit("destination contains another release, choose a new directory")
    else:
        staging.rename(dst)
        print("course package verified and imported")
