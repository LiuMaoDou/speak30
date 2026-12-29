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


def parse(xml, lang):
    root = fromstring(xml)
    if any(
        x.get("is_rejected", "").lower() in ("true", "1", "yes") for x in root.iter()
    ):
        raise EvaluationError("未能评测，请在安静环境中对照原文重读。")
    result = next((x for x in root.iter() if x.get("total_score") is not None), None)
    if result is None or number(result.get("total_score")) is None:
        raise EvaluationError("评分缺失，请重试。")
    fields = ["total", "fluency", "integrity"] + (
        ["accuracy"] if lang == "en" else ["phone", "tone"]
    )
    out = {
        k: number(result.get(k + "_score"))
        for k in fields
        if number(result.get(k + "_score")) is not None
    }
    out["words"] = []
    for w in result.iter("word"):
        token = w.get("content", "").strip()
        if not token or token in ("sil", "fil", "<sil>", "<fil>", "<content>"):
            continue
        code = w.get("dp_message", "")
        score = number(w.get("total_score"))
        issue = {"16": "漏读", "32": "增读", "64": "回读", "128": "替换"}.get(code)
        if issue or score is not None:
            out["words"].append(dict(text=token, score=score, issue=issue))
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
