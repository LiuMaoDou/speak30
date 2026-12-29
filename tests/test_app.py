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
