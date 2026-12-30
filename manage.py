from server import db, create_user, catalog, courses, CONTENT
import getpass, sys, pathlib, sqlite3, subprocess, re


def check():
    ids = {f"{lang}-{n:02}" for lang in ("en", "zh") for n in range(1, 31)}
    assert len(catalog) == 60 and set(courses) == ids
    texts = set()
    drills = set()
    for cid, c in courses.items():
        ss = c["segments"]
        assert c["id"] == cid and c["challenge"] and c["focus"] and c["intro"]
        for t in c["focus"]:
            assert t["quote"] in ss[t["segment"] - 1]["text"] and t["tip"]
        assert len(ss) >= 3 and all(
            s["id"] == i + 1
            and s["text"]
            and (s.get("translation") or cid.startswith("zh"))
            for i, s in enumerate(ss)
        )
        text = "".join(s["text"] for s in ss)
        assert text not in texts
        texts.add(text)
        for key in c.get("pronunciations", {}).values():
            drills.add(("words", key))
        for s in ss:
            parts = s.get("sentences", [])
            if parts:
                assert "".join(s["text"].split()) == "".join(
                    "".join(r["text"].split()) for r in parts
                )
                pos = s["start"]
                for r in parts:
                    assert r["start"] == pos and r["end"] > pos and r["text"].strip()
                    pos = r["end"]
                    drills.add(("sentences", r["track"]))
                assert pos == s["end"]
        if c.get("duration"):
            f = CONTENT / "media" / (cid + ".mp3")
            assert f.is_file()
            assert all(
                s["start"] == (ss[i - 1]["end"] if i else 0) and s["end"] > s["start"]
                for i, s in enumerate(ss)
            )
            assert ss[-1]["end"] == c["duration"]
            if "--decode" in sys.argv:
                subprocess.run(
                    [
                        "ffmpeg",
                        "-v",
                        "error",
                        "-xerror",
                        "-i",
                        str(f),
                        "-f",
                        "null",
                        "-",
                    ],
                    check=True,
                )
                dur = float(
                    subprocess.check_output(
                        [
                            "ffprobe",
                            "-v",
                            "error",
                            "-show_entries",
                            "format=duration",
                            "-of",
                            "csv=p=0",
                            str(f),
                        ]
                    )
                )
                assert abs(dur - c["duration"]) < 0.1
        elif "--require-audio" in sys.argv:
            raise ValueError(cid + " 缺音频")
    for kind, key in drills:
        assert re.fullmatch("[a-f0-9]{16}", key)
        f = CONTENT / kind / (key + ".mp3")
        assert f.is_file() and f.stat().st_size > 0
        if "--decode" in sys.argv:
            subprocess.run(
                ["ffmpeg", "-v", "error", "-xerror", "-i", str(f), "-f", "null", "-"],
                check=True,
            )
    print(len(drills), "drill clips verified")
    print(
        "60 courses verified,",
        sum(bool(c.get("duration")) for c in catalog),
        "audio tracks",
    )


if __name__ == "__main__":
    match sys.argv[1]:
        case "user":
            create_user(
                sys.argv[2],
                getpass.getpass()
                if sys.stdin.isatty()
                else sys.stdin.readline().strip(),
            )
        case "backup":
            path = pathlib.Path(sys.argv[2])
            with path.open("xb"):
                pass
            path.chmod(0o600)
            with db() as src, sqlite3.connect(path) as dest:
                src.backup(dest)
        case "check":
            check()
        case _:
            raise SystemExit(
                "user NAME | backup FILE | check [--decode] [--require-audio]"
            )
