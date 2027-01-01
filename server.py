from pathlib import Path
from contextlib import contextmanager
from collections import defaultdict, deque
import asyncio, hashlib, hmac, json, os, re, secrets, sqlite3, time, wave, io, array
from fastapi import FastAPI, HTTPException, Request, Depends, Response
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse
from starlette.datastructures import UploadFile
from pydantic import BaseModel, Field
import ise
import transcribe

ROOT = Path(__file__).parent.resolve()
CONTENT = Path(os.getenv("CONTENT", ROOT / "content"))
PREFIX = os.getenv("BASE_PATH", "").rstrip("/")
if not re.fullmatch(r"(/[A-Za-z0-9_-]+)*", PREFIX):
    raise ValueError("Invalid BASE_PATH")
INDEX = (ROOT / "web/index.html").read_text().replace('"/web/', f'"{PREFIX}/web/')
DATA = Path(os.getenv("DATA", ROOT / "data"))
DATA.mkdir(exist_ok=True, parents=True, mode=0o700)
SECURE = os.getenv("SECURE_COOKIE", "1") == "1"
COOKIE = "__Host-speak30" if SECURE else "speak30"
LIMIT = 32000 * 600 + 44
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
catalog = (
    json.loads((CONTENT / "catalog.json").read_text())
    if (CONTENT / "catalog.json").is_file()
    else []
)
courses = {
    d["id"]: json.loads((CONTENT / "courses" / (d["id"] + ".json")).read_text())
    for d in catalog
}


def fail(msg, status=400):
    raise HTTPException(status, msg)


@contextmanager
def db():
    con = sqlite3.connect(DATA / "study.sqlite3", timeout=5)
    con.row_factory = sqlite3.Row
    try:
        with con:
            yield con
    finally:
        con.close()


with db() as con:
    if con.execute("PRAGMA user_version").fetchone()[0] > 1:
        raise RuntimeError(
            "Database is newer than this build. Restore a matching version."
        )
    con.executescript("""
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS users(name TEXT PRIMARY KEY, salt TEXT, digest BLOB, settings TEXT DEFAULT '{}');
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, name TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS events(name TEXT, id TEXT, ts INTEGER, kind TEXT, course TEXT, scope TEXT, payload TEXT, PRIMARY KEY(name,id));
    CREATE INDEX IF NOT EXISTS history ON events(name,ts);
    CREATE TABLE IF NOT EXISTS clips(id TEXT PRIMARY KEY, name TEXT, course TEXT, scope TEXT, ts INTEGER, wav BLOB);
    CREATE INDEX IF NOT EXISTS clips_user ON clips(name,ts);
    PRAGMA user_version=1;
    """)


def password(value, salt):
    return hashlib.scrypt(value.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1)


def create_user(name, secret):
    if not re.fullmatch(r"[\w.-]{1,32}", name) or len(secret) < 12:
        raise ValueError("账号格式错误或口令不足 12 位")
    salt = secrets.token_hex(16)
    with db() as con:
        con.execute(
            "INSERT OR REPLACE INTO users(name,salt,digest,settings) VALUES(?,?,?,COALESCE((SELECT settings FROM users WHERE name=?),'{}'))",
            (name, salt, password(secret, salt), name),
        )
        con.execute("DELETE FROM sessions WHERE name=?", (name,))


buckets = defaultdict(deque)


def limit(key, n, period=60):
    now = time.monotonic()
    b = buckets[key]
    while b and b[0] < now - period:
        b.popleft()
    if len(b) >= n:
        fail("请求频繁，请稍后再试", 429)
    b.append(now)
    if len(buckets) > 2000:
        for k in list(buckets):
            if not buckets[k] or buckets[k][-1] < now - 3600:
                buckets.pop(k, None)


@app.middleware("http")
async def guard(req, call_next):
    if req.method not in ("GET", "HEAD"):
        origin = req.headers.get("origin")
        expected = os.environ.get("ORIGIN") or str(req.base_url).rstrip("/")
        if (origin and origin != expected) or req.headers.get("x-speak") != "1":
            return JSONResponse({"detail": "请求来源不匹配"}, 403)
        max_body = {
            "/api/clips": LIMIT,
            "/api/score": LIMIT,
            "/api/transcribe": 180 * 32000 + 44,
            "/api/quick-score": 180 * 32000 + 16384,
        }.get(req.url.path, 2000000)
        if (
            not req.headers.get(
                "content-length", "0" if req.method == "DELETE" else ""
            ).isdigit()
            or int(req.headers.get("content-length", "0")) > max_body
        ):
            return JSONResponse({"detail": "请求过大或长度无效"}, 413)
    r = await call_next(req)
    r.headers["X-Content-Type-Options"] = "nosniff"
    r.headers["Referrer-Policy"] = "no-referrer"
    r.headers["Content-Security-Policy"] = (
        "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; form-action 'self'"
    )
    r.headers["Permissions-Policy"] = "microphone=(self), camera=(), geolocation=()"
    r.headers.setdefault(
        "Cache-Control",
        "no-store" if not req.url.path.startswith("/web/") else "no-cache",
    )
    return r


def sid(req):
    return hashlib.sha256(req.cookies.get(COOKIE, "").encode()).hexdigest()


def user(req: Request):
    with db() as con:
        row = con.execute(
            "SELECT name FROM sessions WHERE id=? AND expires>?",
            (sid(req), time.time()),
        ).fetchone()
    if not row:
        fail("请先登录", 401)
    return row[0]


class Login(BaseModel):
    name: str = Field(max_length=32)
    password: str = Field(max_length=200)


@app.post("/api/login")
async def login(req: Request, params: Login, res: Response):
    limit("login:" + req.client.host, 12, 300)
    with db() as con:
        row = con.execute("SELECT * FROM users WHERE name=?", (params.name,)).fetchone()
    actual = await asyncio.to_thread(
        password, params.password, row["salt"] if row else "00" * 16
    )
    if not row or not hmac.compare_digest(actual, row["digest"]):
        fail("用户名或口令不正确", 403)
    key = secrets.token_urlsafe(36)
    ttl = 30 * 86400
    with db() as con:
        con.execute(
            "DELETE FROM sessions WHERE expires<=? OR id=?", (time.time(), sid(req))
        )
        con.execute(
            "INSERT INTO sessions VALUES(?,?,?)",
            (hashlib.sha256(key.encode()).hexdigest(), params.name, time.time() + ttl),
        )
    res.set_cookie(
        COOKIE, key, max_age=ttl, httponly=True, secure=SECURE, samesite="strict"
    )
    return {"ok": True}


@app.post("/api/logout")
def logout(req: Request, res: Response):
    with db() as con:
        con.execute("DELETE FROM sessions WHERE id=?", (sid(req),))
    res.delete_cookie(COOKIE, secure=SECURE, httponly=True, samesite="strict")
    return {"ok": True}


@app.get("/health")
def health():
    with db() as con:
        con.execute("SELECT 1")
    return {
        "ok": True,
        "courses": len(catalog),
        "audio": sum(bool(c.get("duration")) for c in catalog),
    }


def course(cid):
    if cid not in courses:
        fail("未找到课程", 404)
    return courses[cid]


@app.get("/api/course/{cid}")
def lesson(cid: str, u=Depends(user)):
    return course(cid)


@app.get("/api/focus/{cid}/{num}")
def focus_audio(cid: str, num: int, u=Depends(user)):
    f = course(cid)["focus"]
    if not 1 <= num <= len(f) or not f[num - 1].get("track"):
        fail("未找到专项音频", 404)
    return FileResponse(
        CONTENT / "media" / f"{cid}-s{num}.mp3",
        media_type="audio/mpeg",
        headers={"Cache-Control": "private, max-age=3600"},
    )


@app.get("/api/drill/{kind}/{key}")
def drill_audio(kind: str, key: str, u=Depends(user)):
    if kind not in ("words", "sentences") or not re.fullmatch("[a-f0-9]{16}", key):
        fail("未找到练习音频", 404)
    path = CONTENT / kind / (key + ".mp3")
    if not path.is_file():
        fail("未找到练习音频", 404)
    return FileResponse(
        path,
        media_type="audio/mpeg",
        headers={"Cache-Control": "private, max-age=86400"},
    )


@app.get("/api/audio/{cid}")
def audio(cid: str, u=Depends(user)):
    if not course(cid).get("duration"):
        fail("尚未配置音频", 404)
    return FileResponse(
        CONTENT / "media" / (cid + ".mp3"),
        media_type="audio/mpeg",
        headers={"Cache-Control": "private, max-age=3600"},
    )


class Settings(BaseModel):
    threshold: int = Field(85, ge=1, le=100)
    size: int = Field(21, ge=16, le=32)
    spacing: float = Field(1.85, ge=1.4, le=2.5)
    dark: bool = False
    scroll: bool = True
    speed: float = 1
    translate: bool = False


@app.put("/api/settings")
def settings(s: Settings, u=Depends(user)):
    if s.speed not in (0.75, 0.9, 1, 1.25, 1.5):
        fail("倍速不支持")
    with db() as con:
        con.execute(
            "UPDATE users SET settings=? WHERE name=?", (s.model_dump_json(), u)
        )
    return s


@app.get("/api/session")
def session(req: Request, lesson_id: str = ""):
    with db() as con:
        row = con.execute(
            "SELECT name FROM sessions WHERE id=? AND expires>?",
            (sid(req), time.time()),
        ).fetchone()
    if not row:
        return {"signedIn": False}
    data = load_state(row[0])
    if lesson_id:
        data["lesson"] = course(lesson_id)
    return JSONResponse(data)


@app.get("/api/me")
def state(u=Depends(user)):
    return JSONResponse(load_state(u))


def load_state(u):
    with db() as con:
        settings = Settings(
            **json.loads(
                con.execute("SELECT settings FROM users WHERE name=?", (u,)).fetchone()[
                    0
                ]
            )
        )
        events = [
            dict(
                id=e[0],
                ts=e[1],
                course=e[2],
                scope=e[3],
                kind=e[4],
                data=json.loads(e[5]),
            )
            for e in con.execute(
                "SELECT id,ts,course,scope,kind,payload FROM events WHERE name=? ORDER BY ts",
                (u,),
            )
        ]
        clips = [
            dict(e)
            for e in con.execute(
                "SELECT id,ts,course,scope FROM clips WHERE name=? ORDER BY ts DESC",
                (u,),
            )
        ]
    return dict(
        name=u,
        settings=settings.model_dump(),
        events=events,
        clips=clips,
        catalog=catalog,
        configured=ise.ready(),
        transcription=transcribe.ready(),
    )


def target(d, scope):
    seg = d["segments"]
    if scope == "all":
        return "\n".join(s["text"] for s in seg), "read_chapter"
    if scope == "challenge":
        return "", ""
    if not re.fullmatch(r"[ps][1-9][0-9]{0,2}", scope):
        fail("练习范围无效")
    i = int(scope[1:]) - 1
    if scope[0] == "p" and i < len(seg):
        return seg[i]["text"], "read_sentence"
    if scope[0] == "s" and i < len(d["focus"]):
        t = d["focus"][i]["quote"]
        word = bool(re.fullmatch("[a-zA-Z’'-]+", t) or re.fullmatch("[一-龥]{1,4}", t))
        return t, "read_word" if word else "read_sentence"
    fail("未找到该片段")


class Event(BaseModel):
    id: str = Field(pattern=r"^[a-zA-Z0-9_-]{8,80}$")
    ts: int = Field(gt=0, le=4000000000000)
    course: str = Field(max_length=8)
    scope: str = Field(max_length=16)
    kind: str = Field(pattern=r"^(start|time|done|favorite|practice|score|self)$")
    data: dict = {}


def write(con, u, e):
    con.execute(
        "INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?,?)",
        (
            u,
            e.id,
            e.ts,
            e.kind,
            e.course,
            e.scope,
            json.dumps(e.data, ensure_ascii=False),
        ),
    )


def validate(e, imports=False):
    d = course(e.course)
    target(d, e.scope)
    if e.ts > time.time() * 1000 + 86400000:
        fail("时间无效")
    if e.kind == "score":
        if not imports or ise.number(e.data.get("total")) is None:
            fail("不接受自填分数")
        e.data = {
            "imported": True,
            "total": ise.number(e.data["total"]),
            "version": str(e.data.get("version", ""))[:20],
        }
    elif e.kind == "time":
        n = e.data.get("seconds")
        if type(n) != int or not 1 <= n <= 300:
            fail("练习时长无效")
        e.data = {"seconds": n}
    elif e.kind == "self":
        e.data = {"note": str(e.data.get("note", ""))[:400]}
    elif e.kind == "favorite":
        e.data = {"on": bool(e.data.get("on"))}
    else:
        e.data = {}
    return e


@app.post("/api/events")
def events(items: list[Event], u=Depends(user)):
    if len(items) > 500:
        fail("请分批保存")
    with db() as con:
        for e in items:
            write(con, u, validate(e))
    return {"ok": True}


@app.post("/api/import")
def restore(items: list[Event], u=Depends(user)):
    if len(items) > 10000:
        fail("最多导入一万条记录")
    with db() as con:
        for e in items:
            write(con, u, validate(e, True))
        return {"count": con.total_changes}


def read_audio(wav):
    if len(wav) > LIMIT:
        fail("录音最长十分钟")
    try:
        with wave.open(io.BytesIO(wav)) as f:
            if (f.getframerate(), f.getnchannels(), f.getsampwidth()) != (16000, 1, 2):
                fail("请使用 16kHz 单声道录音")
            pcm = f.readframes(f.getnframes())
    except (EOFError, wave.Error, ValueError):
        fail("录音格式错误")
    if len(pcm) < 8000 or len(pcm) % 2:
        fail("录音太短，请重新录制")
    if not any(abs(i) > 130 for i in array.array("h", pcm)):
        fail("没有听到声音，请检查麦克风")
    return wav, pcm


@app.post("/api/clips")
async def save_clip(req: Request, cid: str, scope: str, u=Depends(user)):
    target(course(cid), scope)
    limit("clip:" + u, 15)
    wav, _ = read_audio(await req.body())
    key = secrets.token_hex(16)
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        if (
            con.execute(
                "SELECT COALESCE(sum(length(wav)),0) FROM clips WHERE name=?", (u,)
            ).fetchone()[0]
            + len(wav)
            > 300 * 1024**2
        ):
            fail("录音空间已满，请删除不需要的录音")
        con.execute(
            "INSERT INTO clips VALUES(?,?,?,?,?,?)",
            (key, u, cid, scope, int(time.time() * 1000), wav),
        )
    return {"id": key}


@app.get("/api/clips/{key}")
def clip(key: str, u=Depends(user)):
    with db() as con:
        row = con.execute(
            "SELECT wav FROM clips WHERE id=? AND name=?", (key, u)
        ).fetchone()
    if not row:
        fail("录音不存在", 404)
    return Response(row[0], media_type="audio/wav")


@app.delete("/api/clips/{key}")
def remove_clip(key: str, u=Depends(user)):
    with db() as con:
        con.execute("DELETE FROM clips WHERE id=? AND name=?", (key, u))
    return {"ok": True}


slots = asyncio.Semaphore(3)
active = set()


def check_quota(u):
    if not ise.ready():
        fail("评测未配置，可先录音和回听", 503)
    if u in active or slots.locked():
        fail("评测进行中，请稍后再试", 429)
    limit("user:" + u, 12)
    limit("all", 40)
    limit("hour:" + u, 100, 3600)


async def evaluate(u, lang, text, category, wav):
    _, pcm = read_audio(wav)
    if len(pcm) > 180 * 32000:
        fail("录音超过三分钟，请保留原录音，逐段评测。")
    if u in active or slots.locked():
        fail("评测进行中", 429)
    active.add(u)
    try:
        async with slots:
            return await ise.evaluate(lang, text, category, pcm)
    except ise.EvaluationError as e:
        fail(str(e), 422)
    except TimeoutError:
        fail("评测超时，请重试", 504)
    except Exception:
        fail("无法完成评测，请检查网络或服务配置", 502)
    finally:
        active.discard(u)


@app.post("/api/transcribe")
async def transcript(req: Request, lang: str, u=Depends(user)):
    if lang not in ("en", "zh"):
        fail("请选择英语或普通话。")
    if not transcribe.ready():
        fail("自动转写未配置，请联系管理员安装语音模型。", 503)
    limit("asr:" + u, 6)
    limit("asr-all", 18)
    limit("asr-hour:" + u, 60, 3600)
    _, pcm = read_audio(await req.body())
    if transcribe.LOCK.locked():
        fail("正在处理其他录音，请稍后重试转写。", 429)
    try:
        text = await transcribe.run(lang, pcm)
    except TimeoutError:
        fail("转写超时，请重试或缩短录音。", 504)
    except Exception:
        fail("转写失败，请重试或检查语音模型。", 502)
    if not text or not any(c.isalpha() for c in text):
        fail("没有识别到有效语音，请回听并检查所选语言。", 422)
    return {"text": text}


def quick_text(lang, raw):
    if not isinstance(raw, str) or not raw.strip() or len(raw) > 5000:
        fail("请核对转写稿，最多 5000 个字符。")
    text = " ".join(raw.split())
    if lang == "en":
        if not re.search("[a-zA-Z]", text) or not re.fullmatch(
            r"""[a-zA-Z0-9 .,!?:;'’‘"“”…—–-]+""", text
        ):
            fail("请使用英文和常用标点，检查所选语言。")
        pattern = r"[a-zA-Z0-9]+(?:['’-][a-zA-Z0-9]+)*"
        units = re.findall(pattern, text)
        if len(units) > 1000 or any(
            len(line.encode()) > 1024 or len(re.findall(pattern, line)) > 100
            for line in re.split(r"[.!?;]", text)
        ):
            fail("请核对英文断句，每句最多 100 词、1024 字节，全文最多 1000 词。")
    elif lang == "zh":
        units = re.findall(r"[一-鿿]", text)
        if not units or not re.fullmatch(
            r"""[一-鿿 ，。！？、：；“”‘’…—,.!?:;]+""", text
        ):
            fail("请使用汉字和常用标点，数字请写成汉字。")
        if any(
            len(re.findall("[一-鿿]", line)) > 100
            for line in re.split("[。！？.!?]", text)
        ):
            fail("请核对普通话断句，每句最多 100 个汉字。")
    else:
        fail("请选择英语或普通话。")
    return text, "read_chapter" if len(units) > 100 else "read_sentence"


@app.post("/api/quick-score")
async def quick_score(req: Request, u=Depends(user)):
    check_quota(u)
    async with req.form(max_files=1, max_fields=2, max_part_size=16384) as form:
        lang = form.get("lang")
        text, category = quick_text(lang, form.get("text"))
        file = form.get("audio")
        if not isinstance(file, UploadFile):
            fail("请先录音。")
        wav = await file.read()
    # Ad hoc text, scores and recordings stay out of course history.
    return await evaluate(u, lang, text, category, wav)


@app.post("/api/score")
async def score(req: Request, cid: str, scope: str, u=Depends(user)):
    d = course(cid)
    text, category = target(d, scope)
    if not category:
        fail("脱稿练习请回听自评")
    check_quota(u)
    result = await evaluate(u, d["lang"], text, category, await req.body())
    with db() as con:
        threshold = Settings(
            **json.loads(
                con.execute("SELECT settings FROM users WHERE name=?", (u,)).fetchone()[
                    0
                ]
            )
        ).threshold
        e = Event(
            id=secrets.token_hex(16),
            ts=int(time.time() * 1000),
            course=cid,
            scope=scope,
            kind="score",
            data=dict(
                **result,
                threshold=threshold,
                version=d["version"],
                passed=result["total"] >= threshold,
            ),
        )
        write(con, u, e)
    return e


app.mount("/web", StaticFiles(directory=ROOT / "web"))


@app.get("/")
@app.get("/study")
@app.get("/settings")
@app.get("/library")
@app.get("/{language}/{day}")
def index(language: str = "", day: str = ""):
    if language and f"{language}-{day}" not in courses:
        fail("未找到该课程", 404)
    return Response(INDEX, media_type="text/html")
