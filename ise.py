"""Server-side iFlytek ISE client. Neither signed URLs nor speech are logged."""

import asyncio, base64, email.utils, hashlib, hmac, json, math, os
from urllib.parse import urlencode
from defusedxml.ElementTree import fromstring
from websockets.asyncio.client import connect

HOST = "ise-api.xfyun.cn"
PATH = "/v2/open-ise"


class EvaluationError(Exception):
    pass


def ready():
    return all(
        os.getenv("XFYUN_" + k, "").strip() for k in ("APP_ID", "API_KEY", "API_SECRET")
    )


def signed_url():
    date = email.utils.formatdate(usegmt=True)
    body = f"host: {HOST}\ndate: {date}\nGET {PATH} HTTP/1.1"
    digest = hmac.new(
        os.environ["XFYUN_API_SECRET"].encode(), body.encode(), hashlib.sha256
    ).digest()
    signature = base64.b64encode(digest).decode()
    auth = f'api_key="{os.environ["XFYUN_API_KEY"]}", algorithm="hmac-sha256", headers="host date request-line", signature="{signature}"'
    return f"wss://{HOST}{PATH}?" + urlencode(
        dict(
            date=date, host=HOST, authorization=base64.b64encode(auth.encode()).decode()
        )
    )


def number(x):
    try:
        v = float(x)
        if math.isfinite(v) and 0 <= v <= 100:
            return v
    except (ValueError, TypeError):
        pass


READING_ERRORS = {"16": "漏读", "32": "增读", "64": "回读", "128": "替换"}
NON_SPEECH = {"sil", "silv", "fil", "sp"}


def speech_text(node):
    value = node.get("content", "").strip()
    if (
        node.get("rec_node_type") == "sil"
        or value.lower().strip("<>[]") in NON_SPEECH
        or value in ("<content>", "[content]")
    ):
        return ""
    return value if any(c.isalpha() for c in value) else ""


def metrics(node, lang, sentence=False):
    fields = ["total"]
    if not sentence:
        fields += ["integrity", "fluency"]
    if lang == "en":
        fields += ["accuracy", "standard"]
        if sentence:
            fields.append("fluency")
        count = node.get("word_count")
        if count and count.isdecimal() and int(count) < 5:
            fields.remove("standard")
    else:
        fields += ["phone", "tone"]
    return {k: v for k in fields if (v := number(node.get(k + "_score"))) is not None}


def word_detail(w, lang):
    text = speech_text(w)
    if not text:
        return
    errors = []

    def add(issue):
        if issue and issue not in errors:
            errors.append(issue)

    add(READING_ERRORS.get(w.get("dp_message")))
    item = dict(text=text, score=number(w.get("total_score")))
    syllables = [s for s in w.iter("syll") if speech_text(s)]
    if lang == "zh":
        symbol = next(
            (s.get("symbol") for s in syllables if s.get("symbol")), None
        ) or w.get("symbol")
        if symbol:
            item["symbol"] = symbol
        for unit in syllables:
            add(READING_ERRORS.get(unit.get("dp_message")))
        for p in w.iter("phone"):
            if not speech_text(p):
                continue
            code = p.get("dp_message")
            if code not in (None, "0"):
                add(READING_ERRORS.get(code))
                continue
            perr = p.get("perr_msg")
            if perr in ("1", "3"):
                add({"0": "声母", "1": "韵母"}.get(p.get("is_yun"), "声韵") + "有误")
            if perr in ("2", "3"):
                add("声调有误")
    else:
        parts = []
        for i, s in enumerate(syllables, 1):
            score = number(s.get("syll_score"))
            wrong = s.get("serr_msg") in ("1", "2049")
            if wrong:
                add(f"第 {i} 音节有误")
            if score is not None or wrong:
                parts.append(dict(index=i, score=score))
        if parts and (len(syllables) > 1 or errors):
            item["syllables"] = parts
        if not errors:
            for p in w.iter("phone"):
                issue = READING_ERRORS.get(p.get("dp_message"))
                if issue and speech_text(p):
                    add(f"音素 {speech_text(p)} {issue}")
    item["issue"] = "、".join(errors) or None
    return item


def parse(xml, lang):
    root = fromstring(xml)
    for node in root.iter():
        if node.get("is_rejected", "").lower() in ("true", "1", "yes"):
            message = {
                "28673": "音量过低，请靠近麦克风再读一次。",
                "28676": "讯飞未能将录音和原文对齐，请先回听，再按段重读。",
                "28680": "背景噪声过大，请换到安静的地方重试。",
                "28689": "未检测到声音，请检查麦克风。",
                "28690": "录音出现削波，请离麦克风稍远一些。",
            }.get(node.get("except_info"), "请在安静环境中对照原文重读。")
            raise EvaluationError("本次未计分。" + message)
    result = next(
        (
            x
            for x in root.iter()
            if x.tag in ("read_chapter", "read_sentence", "read_word", "read_syllable")
            and x.get("total_score") is not None
        ),
        None,
    )
    if result is None or number(result.get("total_score")) is None:
        raise EvaluationError("评分缺失，请重试。")
    out = metrics(result, lang)
    out["words"] = [item for w in result.iter("word") if (item := word_detail(w, lang))]
    out["sentences"] = []
    for s in result.iter("sentence"):
        scores = metrics(s, lang, True)
        if scores and speech_text(s):
            out["sentences"].append(dict(text=speech_text(s), **scores))
    return out


def params(lang, text, category):
    text = text.replace("’", "'").replace("…", ".").replace("“", "").replace("”", "")
    if lang == "en":
        text = "[content]" + text
    return dict(
        common={"app_id": os.environ["XFYUN_APP_ID"]},
        business=dict(
            sub="ise",
            cmd="ssb",
            ent=lang + "_vip" if lang == "en" else "cn_vip",
            category=category,
            group="adult",
            aue="raw",
            tte="utf-8",
            rstcd="utf8",
            rst="entirety",
            ise_unite="1",
            extra_ability="multi_dimension",
            text="\ufeff" + text,
            ttp_skip=True,
        ),
        data={"status": 0},
    )


async def evaluate(lang, text, category, pcm):
    async with asyncio.timeout(215):
        async with connect(
            signed_url(), open_timeout=10, close_timeout=2, max_size=6000000, proxy=None
        ) as ws:
            await ws.send(json.dumps(params(lang, text, category)))

            async def transmit():
                for offset in range(0, len(pcm), 1280):
                    chunk = pcm[offset : offset + 1280]
                    last = offset + 1280 >= len(pcm)
                    await ws.send(
                        json.dumps(
                            dict(
                                business=dict(
                                    cmd="auw",
                                    aus=4 if last else (1 if not offset else 2),
                                ),
                                data=dict(
                                    status=2 if last else 1,
                                    data=base64.b64encode(chunk).decode(),
                                ),
                            )
                        )
                    )
                    if not last:
                        await asyncio.sleep(0.04)

            job = asyncio.create_task(transmit())
            try:
                while True:
                    msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=195))
                    code = msg.get("code", 0)
                    if code:
                        if code in (
                            11200,
                            11201,
                            11202,
                            11203,
                            11204,
                            11205,
                            11206,
                            11207,
                            11208,
                            11209,
                            11210,
                            11211,
                            11212,
                            11213,
                        ):
                            raise EvaluationError("请检查评测服务授权与额度。")
                        raise EvaluationError(
                            "评测服务返回错误 " + str(int(code)) + "，请稍后重试。"
                        )
                    result = msg.get("data") or {}
                    if result.get("status") == 2:
                        return parse(base64.b64decode(result["data"]), lang)
            finally:
                job.cancel()
                await asyncio.gather(job, return_exceptions=True)
