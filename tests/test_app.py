import os, io, wave, struct, uuid, time, sys, tempfile
from pathlib import Path
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sandbox = tempfile.TemporaryDirectory()
os.environ.update(DATA=sandbox.name, CONTENT=sandbox.name, SECURE_COOKIE="0")
import server as s
import ise

d = dict(
    id="en-01",
    lang="en",
    title="A story",
    version="1",
    segments=[dict(id=1, text="A story.")],
    focus=[dict(segment=1, quote="story")],
)
s.courses = {d["id"]: d}
s.catalog = [d]


def client(name):
    c = TestClient(s.app, headers={"x-speak": "1"})
    s.create_user(name, "example-only-1234")
    assert (
        c.post(
            "/api/login", json=dict(name=name, password="example-only-1234")
        ).status_code
        == 200
    )
    return c


def audio(n=16000, vol=4200):
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setparams((1, 2, 16000, 0, "NONE", "NONE"))
        w.writeframes(struct.pack("<h", vol) * n)
    return b.getvalue()


def test_private():
    c = TestClient(s.app)
    for p in ["me", "audio/en-01", "course/en-01"]:
        assert c.get("/api/" + p).status_code == 401
    assert c.post("/api/login", json={}).status_code == 403
    assert c.get("/api/session?lesson_id=en-01").json() == {"signedIn": False}
    c = client("test1")
    assert c.get("/api/session?lesson_id=en-01").json()["lesson"]["id"] == "en-01"
    assert "lesson" not in c.get("/api/session").json()
    assert c.get("/api/session?lesson_id=zh-99").status_code == 404
    assert (
        c.post("/api/logout", headers={"origin": "https://example.invalid"}).status_code
        == 403
    )
    assert c.post("/api/logout").is_success
    assert c.get("/api/me").status_code == 401


def test_clip():
    c = client("test2")
    b = client("test3")
    p = "/api/clips?cid=en-01&scope=p1"
    for buf in [audio(500), audio(vol=0), b"xyz"]:
        assert c.post(p, content=buf).status_code == 400
    key = c.post(p, content=audio()).json()["id"]
    path = "/api/clips/" + key
    assert c.get(path).content == audio()
    assert b.get(path).status_code == 404
    assert b.delete(path).is_success
    assert c.get(path).is_success
    assert c.delete(path).is_success
    assert c.get(path).status_code == 404


def test_sync():
    c = client("test4")
    e = dict(
        id=uuid.uuid4().hex,
        kind="practice",
        course="en-01",
        scope="p1",
        ts=int(time.time() * 1000),
    )
    assert c.post("/api/events", json=[e, e]).is_success
    assert len(c.get("/api/me").json()["events"]) == 1
    assert c.post("/api/events", json=[dict(e, kind="score")]).status_code == 400
    assert c.put("/api/settings", json={"threshold": 101}).status_code == 422
    assert c.post("/api/import", json=[e]).json()["count"] == 0
    assert c.post("/api/events", json=[dict(e, scope="p98")]).status_code == 400


def test_eval(monkeypatch):
    c = client("test5")
    p = "/api/score?cid=en-01&scope=all"
    monkeypatch.setattr(ise, "ready", lambda: False)
    assert c.post(p, content=audio()).status_code == 503
    monkeypatch.setattr(ise, "ready", lambda: True)
    for raw, want in [(84.99, False), (85, True)]:

        async def evaluate(lang, text, category, pcm):
            assert category == "read_chapter" and len(pcm) == 32000
            return dict(total=raw)

        monkeypatch.setattr(ise, "evaluate", evaluate)
        assert c.post(p, content=audio()).json()["data"]["passed"] == want
    for exc, status in [
        (ise.EvaluationError("reject"), 422),
        (TimeoutError(), 504),
        (OSError(), 502),
    ]:

        async def offline(*args):
            raise exc

        monkeypatch.setattr(ise, "evaluate", offline)
        assert c.post(p, content=audio()).status_code == status
    assert c.post(p, content=audio(181 * 16000)).status_code == 400
    assert len(c.get("/api/me").json()["events"]) == 2


def test_xml():
    x = b'<root><read_sentence total_score="92" accuracy_score="0" phone_score="81" tone_score="82"><word content="test" total_score="76"/></read_sentence></root>'
    z = ise.parse(x, "zh")
    assert (
        "accuracy" not in z
        and z["tone"] == 82
        and z["phone"] == 81
        and z["words"][0]["score"] == 76
    )
    assert ise.parse(x, "en")["accuracy"] == 0
    for bad in [
        b"<result/>",
        b'<test total_score="nan"/>',
        b'<test is_rejected="true" total_score="0"/>',
    ]:
        with pytest.raises(ise.EvaluationError):
            ise.parse(bad, "en")


def test_languages_and_threshold(monkeypatch):
    c = client("test6")
    z = dict(
        id="zh-01",
        lang="zh",
        version="2",
        segments=[dict(text="雨停了。")],
        focus=[dict(quote="雨")],
    )
    monkeypatch.setitem(s.courses, z["id"], z)
    monkeypatch.setattr(ise, "ready", lambda: True)

    async def fake(lang, text, category, pcm):
        assert (lang, text, category) == ("zh", "雨停了。", "read_sentence")
        return dict(total=85, phone=81, tone=83)

    monkeypatch.setattr(ise, "evaluate", fake)
    path = "/api/score?cid=zh-01&scope=p1"
    assert c.put("/api/settings", json={"threshold": 86}).is_success
    assert not c.post(path, content=audio()).json()["data"]["passed"]
    assert c.put("/api/settings", json={"threshold": 85}).is_success
    assert c.post(path, content=audio()).json()["data"]["passed"]
    assert c.post(path.replace("p1", "challenge"), content=audio()).status_code == 400
    events = c.get("/api/me").json()["events"]
    assert [e["data"]["threshold"] for e in events] == [86, 85]
    assert s.target(z, "s1") == ("雨", "read_word")
    assert all(e["course"] == "zh-01" for e in events)


def test_import_atomic():
    c = client("test7")
    e = dict(
        id=uuid.uuid4().hex,
        ts=int(time.time() * 1000),
        course="en-01",
        scope="all",
        kind="score",
        data={"total": 90},
    )
    bad = dict(e, id=uuid.uuid4().hex, data={"total": 101})
    assert c.post("/api/import", json=[e, bad]).status_code == 400
    assert c.get("/api/me").json()["events"] == []
    assert c.post("/api/import", json=[e, e]).json() == {"count": 1}
    assert c.get("/api/me").json()["events"][0]["data"]["imported"]


def test_english_detail():
    raw = b"""<read_sentence><rec_paper><read_chapter total_score="87" standard_score="80.5" word_count="6">
    <sentence content="a test" total_score="76.1" word_count="2" standard_score="0" fluency_score="71">
    <word content="sil" dp_message="32"/><word content="a" total_score="92" />
    <word content="test" total_score="60"><syll content="t eh s t" syll_score="65" serr_msg="1"/></word>
    <word content="." total_score="0"/><word content="content" dp_message="16"/>
    </sentence></read_chapter></rec_paper></read_sentence>"""
    result = ise.parse(raw, "en")
    assert result["standard"] == 80.5
    assert result["sentences"] == [dict(text="a test", total=76.1, fluency=71)]
    assert [w["text"] for w in result["words"]] == ["a", "test", "content"]
    assert result["words"][1]["syllables"] == [dict(index=1, score=65)]
    assert result["words"][1]["issue"] == "第 1 音节有误"
    assert result["words"][2]["issue"] == "漏读"
    with pytest.raises(ise.EvaluationError):
        ise.parse(b'<read_sentence><sentence total_score="95"/></read_sentence>', "en")


def test_mandarin_detail():
    raw = """<read_chapter total_score="81" accuracy_score="0" phone_score="80">
    <sentence content="早安" fluency_score="0" phone_score="78" total_score="80" tone_score="82">
    <word content="早"><syll content="早" symbol="zao3"><phone content="z" is_yun="0" perr_msg="1"/>
    <phone content="ao" is_yun="1" perr_msg="3"/></syll></word>
    <word content="安"><syll content="安" dp_message="16" symbol="an1"><phone content="an" dp_message="16" perr_msg="16"/></syll></word>
    <word content="好"><syll content="好"><phone content="h" perr_level_msg="3"/></syll></word>
    </sentence></read_chapter>"""
    result = ise.parse(raw.encode(), "zh")
    assert result["sentences"] == [dict(text="早安", phone=78, tone=82, total=80)]
    assert "accuracy" not in result
    assert result["words"][0] == dict(
        text="早", score=None, symbol="zao3", issue="声母有误、韵母有误、声调有误"
    )
    assert result["words"][1]["issue"] == "漏读"
    assert result["words"][2]["issue"] is None


def test_drill_private(monkeypatch, tmp_path):
    monkeypatch.setattr(s, "CONTENT", tmp_path)
    key = "0123456789abcdef"
    for kind in ("words", "sentences"):
        (tmp_path / kind).mkdir()
        (tmp_path / kind / (key + ".mp3")).write_bytes(b"12345678")
        path = f"/api/drill/{kind}/{key}"
        assert TestClient(s.app).get(path).status_code == 401
        c = client("test-" + kind)
        r = c.get(path, headers={"Range": "bytes=0-2"})
        assert r.status_code == 206 and r.content == b"123"
        assert c.get(path + "0").status_code == 404
        assert c.get("/api/drill/media/" + key).status_code == 404


def test_rejected_chapter():
    with pytest.raises(ise.EvaluationError, match="未计分.*按段重读"):
        ise.parse(
            b'<read_chapter is_rejected="true" except_info="28676" total_score="19"/>',
            "en",
        )


def test_quick_transcription(monkeypatch):
    path = "/api/transcribe?lang=zh"
    assert (
        TestClient(s.app, headers={"X-Speak": "1"})
        .post(path, content=audio())
        .status_code
        == 401
    )
    c = client("quick-asr")
    monkeypatch.setattr(s.transcribe, "ready", lambda: False)
    assert c.post(path, content=audio()).status_code == 503
    monkeypatch.setattr(s.transcribe, "ready", lambda: True)
    assert c.post(path.replace("zh", "yue"), content=audio()).status_code == 400
    assert c.post(path, content=audio(vol=0)).status_code == 400
    assert c.post(path, content=audio(181 * 16000)).status_code == 413

    async def recognize(lang, pcm):
        assert lang == "zh" and len(pcm) == 32000
        return "树叶落了。"

    monkeypatch.setattr(s.transcribe, "run", recognize)
    assert c.post(path, content=audio()).json() == {"text": "树叶落了。"}

    async def silence(*args):
        return "..."

    monkeypatch.setattr(s.transcribe, "run", silence)
    assert c.post(path, content=audio()).status_code == 422

    async def timeout(*args):
        raise TimeoutError()

    monkeypatch.setattr(s.transcribe, "run", timeout)
    assert c.post(path, content=audio()).status_code == 504
    assert c.get("/api/me").json()["clips"] == []


def test_quick_score(monkeypatch):
    c = client("quick-ise")
    path = "/api/quick-score"

    def submit(text="We went home.", lang="en", speech=None):
        return c.post(
            path,
            data={"text": text, "lang": lang},
            files={"audio": ("speech.wav", speech or audio(), "audio/wav")},
        )

    monkeypatch.setattr(ise, "ready", lambda: False)
    assert submit().status_code == 503
    monkeypatch.setattr(ise, "ready", lambda: True)
    for bad in ("", "[topic] test", "好", "a " * 101):
        assert submit(bad).status_code == 400
    assert submit(lang="yue").status_code == 400
    assert submit(speech=b"invalid").status_code == 400
    assert submit(speech=audio(vol=0)).status_code == 400
    assert (
        c.post(path, headers={"origin": "https://example.invalid"}).status_code == 403
    )
    calls = []

    async def score(lang, text, category, pcm):
        calls.append((lang, text, category, len(pcm)))
        if text == "No.":
            raise ise.EvaluationError("未计分")
        return ise.parse(
            b'<read_sentence total_score="84.99" accuracy_score="82"><sentence content="We" total_score="83"><word content="We" total_score="83"><syll content="wi" syll_score="80"><phone content="w" dp_message="16"/></syll></word></sentence></read_sentence>',
            lang,
        )

    monkeypatch.setattr(ise, "evaluate", score)
    assert submit("No.").status_code == 422
    out = submit().json()
    assert out["total"] == 84.99 and out["accuracy"] == 82
    assert out["sentences"][0]["total"] == 83
    assert out["words"][0]["syllables"][0]["score"] == 80
    assert "漏读" in out["words"][0]["issue"]
    assert calls[-1] == ("en", "We went home.", "read_sentence", 32000)
    assert submit("风吹过。" * 40, "zh").is_success
    assert calls[-1] == ("zh", "风吹过。" * 40, "read_chapter", 32000)
    state = c.get("/api/me").json()
    assert state["events"] == state["clips"] == []
    assert not s.active
