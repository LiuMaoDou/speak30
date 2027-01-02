import {
  matchSentences,
  matchWords,
  needsReview,
  normalize,
} from "./review.js";
import { mountQuick } from "./quick.js";
import { recorder } from "./recorder.js";
const base = new URL("../", import.meta.url).pathname.slice(0, -1);
const $ = (s) => document.querySelector(s),
  $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const icon = (s, size = 19) =>
  `<svg aria-hidden="true" width="${size}" height="${size}" class="icon"><use href="${base}/web/icons.svg#${s}"/></svg>`;
const brand = `<a class="brand" href="${base}/"><img src="${base}/web/mark.svg" width="38" height="38" alt="">Speak<span>30</span></a>`;
const button = (cmd, i, label, cl = "", title = label) =>
  `<button type="button" class="${cl}" data-cmd="${cmd}" title="${esc(title)}" aria-label="${esc(title)}">${i ? icon(i) : ""}${label}</button>`;
const ib = (cmd, i, title, cl = "bare") => button(cmd, i, "", cl, title);
const pad = (n) => String(n).padStart(2, "0"),
  fmt = (n) => Math.floor(n / 60) + ":" + pad(Math.floor(n % 60));
const langName = (l) => (l == "en" ? "英语" : "普通话"),
  link = (id) => base + "/" + id.replace("-", "/");
const labelScope = (s) =>
  s == "all"
    ? "全文"
    : s == "challenge"
      ? "脱稿挑战"
      : s.startsWith("p")
        ? "第 " + s.slice(1) + " 段"
        : "专项 " + s.slice(1);
const uid = () => crypto.randomUUID();
const ymd = (t) => {
  let d = new Date(t);
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
};
const today = () => ymd(Date.now());
const shell = $("#shell"),
  modal = $("#dialog");
let waiting = false,
  state,
  settings,
  current,
  lang = "en",
  scope = "all",
  interval,
  toastTimer,
  recording,
  processing = false,
  player = null,
  active = 0,
  repeating = false,
  shadow = false,
  loopTimer,
  clipUrl,
  clipBlob,
  clipScope,
  focused = false,
  begin,
  practiced = 0,
  saving = false,
  clockHandle;
const sound = new Audio(),
  mine = new Audio(),
  phrase = new Audio();
function toast(message) {
  clearTimeout(toastTimer);
  $("#notice").textContent = message;
  $("#notice").classList.add("show");
  toastTimer = setTimeout(() => $("#notice").classList.remove("show"), 3800);
}
function dialog(title, body) {
  modal.innerHTML = `<div class="row"><h2>${esc(title)}</h2>${ib("close", "x", "关闭")}</div>${body}`;
  if (!modal.open) modal.showModal();
}
async function api(path, method = "GET", data) {
  const headers = { "X-Speak": "1" };
  const binary = data instanceof Blob || data instanceof FormData;
  if (data && !binary)
    headers["Content-Type"] = "application/json";
  const r = await fetch(base + "/api/" + path, {
    method,
    headers,
    body: binary ? data : JSON.stringify(data),
    keepalive: path === "events",
  });
  if (!r.ok) {
    if (r.status === 401 && state) {
      if (path === "quick-score" || path.startsWith("transcribe?"))
        throw Error("登录已过期。请在新标签页登录同一账号，再回到本页重试。");
      location.reload();
      throw Error("请重新登录");
    }
    const e = await r.json().catch(() => ({}));
    const err = Error(
      typeof e.detail === "string" ? e.detail : "操作未完成，请重试",
    );
    err.status = r.status;
    throw err;
  }
  return r.json();
}
function login() {
  shell.innerHTML = `<main class="welcome"><section class="cover">${brand}<div class="coverText"><div class="kicker">BILINGUAL SPEAKING STUDIO</div><h1>每天，读给自己听。</h1><p>听一段故事，练一句表达。用 30 天，养成开口的习惯。</p></div><img class="art" src="${base}/web/studio.svg" alt="戴着耳机的亨利在咖啡店听故事"></section>
 <section class="access"><form id="login"><div class="kicker">SPEAK30 / 练习室</div><h1>欢迎回来</h1><p>登录后继续英语和普通话练习</p><label>用户名<input required name="name" maxlength="32" autocomplete="username" placeholder="输入用户名"></label><label>登录口令<div class="pass"><input required name="password" type="password" autocomplete="current-password" placeholder="输入登录口令">${ib("show", "eye", "显示口令")}</div></label><small id="error" role="alert"></small><button class="primary wide">进入练习室 ${icon("arrow-right")}</button></form></section></main>`;
  $("#login").onsubmit = async (e) => {
    e.preventDefault();
    let btn = e.submitter;
    btn.disabled = true;
    try {
      await api("login", "POST", Object.fromEntries(new FormData(e.target)));
      await boot();
    } catch (err) {
      $("#error").textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
}
function prefs() {
  document.documentElement.classList.toggle("dark", settings.dark);
  document.documentElement.style.setProperty("--text", settings.size + "px");
  document.documentElement.style.setProperty("--line", settings.spacing);
}
async function setPrefs(changes) {
  Object.assign(settings, changes);
  prefs();
  await api("settings", "PUT", settings);
}
const dbOpen = () =>
  new Promise((resolve, reject) => {
    const req = indexedDB.open("speak30-log" + base, 1);
    req.onupgradeneeded = () =>
      req.result.createObjectStore("pending", { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
async function cache(method, item) {
  const db = await dbOpen();
  try {
    return await new Promise((ok, no) => {
      const tx = db.transaction("pending", "readwrite");
      const store = tx.objectStore("pending");
      const op = method == "getAll" ? store.getAll() : store[method](item);
      tx.oncomplete = () => ok(op.result);
      tx.onabort = () => no(tx.error);
    });
  } finally {
    db.close();
  }
}
async function sync() {
  if (!state) return;
  if (saving) {
    waiting = true;
    return;
  }
  saving = true;
  try {
    const local = (await cache("getAll")).filter((e) => e.owner == state.name);
    for (let i = 0; i < local.length; i += 50) {
      let batch = local.slice(i, i + 50);
      await api("events", "POST", batch);
      await Promise.all(batch.map((e) => cache("delete", e.id)));
    }
  } catch {
    toast("本次记录保存在本机，联网后重试");
  } finally {
    saving = false;
    if (waiting) {
      waiting = false;
      sync();
    }
  }
}
function log(kind, range = scope, data = {}) {
  if (!current) return;
  const event = {
    id: uid(),
    ts: Date.now(),
    kind,
    scope: range,
    course: current.id,
    data,
  };
  state.events.push(event);
  cache("put", { ...event, owner: state.name })
    .then(sync)
    .catch(() =>
      api("events", "POST", [event]).catch(() => toast("未能保存练习进度")),
    );
}
window.addEventListener("online", sync);
function nav() {
  const loc = location.pathname.slice(base.length);
  return `<header><div class="wrap row">${brand}<nav>${[
    ["/", "house", "首页"],
    ["/library", "book-open", "课程"],
    ["/study", "chart-no-axes-combined", "学习中心"],
  ]
    .map(
      ([h, i, t]) =>
        `<a class="${h === loc || (current && h === "/library") ? "selected" : ""}" href="${base}${h}">${icon(i)}${t}</a>`,
    )
    .join(
      "",
    )}</nav><div class="tools">${ib("theme", settings.dark ? "sun" : "moon", "明暗主题")}<a class="avatar" href="${base}/settings" aria-label="设置">${esc(state.name[0].toUpperCase())}</a></div></div></header>`;
}
function events(l) {
  return state.events.filter((e) => e.course.startsWith(l + "-"));
}
const complete = (id) =>
  state.events.some((e) => e.course === id && e.kind === "done");
const best = (id, s = "all") =>
  Math.max(
    -1,
    ...state.events
      .filter(
        (e) =>
          e.kind === "score" &&
          e.course === id &&
          e.scope === s &&
          !e.data.imported &&
          e.data.version === byId(id)?.version,
      )
      .map((e) => e.data.total),
  );
const byId = (id) => state.catalog.find((c) => c.id === id);
function status(c) {
  if (complete(c.id)) return "已完成";
  if (best(c.id) >= settings.threshold) return "已达标";
  return state.events.some(
    (e) => e.course === c.id && ["practice", "score"].includes(e.kind),
  )
    ? "已练习"
    : "";
}
function stats(l) {
  const ev = events(l),
    days = new Set(
      ev
        .filter(
          (e) =>
            ["done", "practice", "score"].includes(e.kind) && !e.data.imported,
        )
        .map((e) => ymd(e.ts)),
    ),
    done = new Set(ev.filter((e) => e.kind == "done").map((e) => e.course));
  let d = new Date(),
    streak = 0;
  if (!days.has(today())) d.setDate(d.getDate() - 1);
  while (days.has(ymd(d))) {
    streak++;
    d.setDate(d.getDate() - 1);
  }
  const minutes = Math.round(
    ev.reduce((n, e) => n + (e.kind === "time" ? e.data.seconds : 0), 0) / 60,
  );
  return { days, done, minutes, streak };
}
function tabs() {
  return `<div class="tabs">${["en", "zh"].map((l) => button("switch:" + l, "", langName(l), l === lang ? "chosen" : "")).join("")}</div>`;
}
function home() {
  let last = state.events.filter((e) => e.kind === "start").at(-1);
  let c = byId(last?.course) || byId("en-02") || state.catalog[0];
  if (!c) return "<h1>还未导入课程</h1><p>请先按部署说明导入独立课程包。</p>";
  return `<section class="hero"><div><div class="kicker">${last ? "继续上次的练习" : "从一段故事开始"}　 /　DAY ${c.id.slice(-2)}</div><h1>${esc(c.title)}</h1><p>${langName(c.lang)} · ${esc(c.topic)}　·　${c.duration ? fmt(c.duration) : c.count + (c.lang == "en" ? " 词" : " 字")}</p><a class="primary" href="${link(c.id)}">${icon("headphones")} ${last ? "继续练习" : "开始练习"} ${icon("arrow-right")}</a></div><img class="art" src="${base}/web/studio.svg" alt=""></section>
 <div class="row section"><h2>我的课程</h2><a href="${base}/library">全部课程 ${icon("chevron-right", 16)}</a></div>
 <div class="pair">${["en", "zh"]
   .map((l) => {
     let info = stats(l),
       t =
         byId(
           events(l)
             .filter((e) => e.kind === "start")
             .at(-1)?.course,
         ) ||
         byId(l + "-01") ||
         state.catalog.find((c) => c.lang === l);
     if (!t) return "";
     return `<a class="card track ${l}" href="${base}/library?lang=${l}"><div class="row"><div class="symbol">${l == "en" ? "Aa" : "字"}</div>${icon("arrow-up-right", 23)}</div><h2>${l === "en" ? "英语口语" : "普通话表达"}</h2><p>Day ${t.id.slice(-2)}　${esc(t.title)}</p><progress max="30" value="${info.done.size}"></progress><div class="row"><small>已完成 ${info.done.size} / 30 课</small><small>${info.minutes} 分钟练习</small></div></a>`;
   })
   .join("")}</div>`;
}
function library() {
  return `<div class="row section"><h1>全部课程</h1>${tabs()}</div><div class="grid">${state.catalog
    .filter((c) => c.lang === lang)
    .map(
      (c) =>
        `<a href="${link(c.id)}" class="card course ${lang}"><div class="row"><strong class="kicker">DAY ${c.id.slice(-2)}</strong><small>${status(c) || (c.duration ? fmt(c.duration) : "设备朗读")}</small></div><h2>${esc(c.title)}</h2><div class="row"><span>${esc(c.topic)}</span>${icon("arrow-right")}</div></a>`,
    )
    .join("")}</div>`;
}
function favorites(l) {
  const map = new Map();
  for (const e of events(l).filter((e) => e.kind === "favorite")) {
    const k = e.course + ":" + e.scope;
    e.data.on ? map.set(k, e) : map.delete(k);
  }
  return map;
}
function saved(s) {
  return favorites(lang).has(current.id + ":" + s);
}
function controls(s) {
  return `<div class="actions" data-range="${s}">${ib("listen:" + s, "volume-2", "听" + labelScope(s))}${ib("loop:" + s, "repeat-1", "循环" + labelScope(s))}${ib("record:" + s, "mic", "录制" + labelScope(s))}${ib("star:" + s, "bookmark", "收藏" + labelScope(s), "bare fav " + (saved(s) ? "on" : ""))}${best(current.id, s) >= 0 ? button("history:" + s, "", best(current.id, s).toFixed(2) + " 分", "mini") : ""}</div>`;
}
function room() {
  const c = current,
    i = state.catalog.indexOf(byId(c.id)),
    day = c.id.slice(-2);
  lang = c.lang;
  const near = (n) =>
    state.catalog[i + n]?.lang === lang
      ? `<a href="${link(state.catalog[i + n].id)}">${n > 0 ? "下一课 →" : "← 上一课"}</a>`
      : "<span></span>";
  return `<div class="row crumbs"><a href="${base}/library?lang=${lang}">${icon("chevron-left", 16)} ${langName(lang)}课程</a><div class="tools">${lang === "en" ? ib("translation", "languages", "切换中文译文", settings.translate ? "bare on" : "bare") : ""}${ib("format", "settings-2", "阅读设置")}${ib("focus", "maximize", "沉浸式阅读")}</div></div>
 <div class="columns"><article class="${lang}"><div class="kicker">DAY ${day}　/　${lang === "en" ? "ENGLISH" : "普通话"}　·　${c.count} ${lang === "en" ? "词" : "字"}　·　${esc(c.voice)}</div>
 <div class="row"><h1>${esc(c.title)}</h1>${ib("star:all", "bookmark", "收藏课文", "bare fav " + (saved("all") ? "on" : ""))}</div><p class="intro">${esc(c.intro)}</p>
 <div id="reading" class="${settings.translate ? "translations" : ""}">${c.segments.map((s, i) => `<section class="para" id="p${s.id}"><div class="number">${pad(s.id)}</div><div><p lang="${lang}" tabindex="0" data-cmd="listen:p${s.id}">${annotation(s)}</p>${s.translation ? `<p class="translation">${esc(s.translation)}</p>` : ""}${controls("p" + s.id)}</div></section>`).join("")}</div>
 <section class="focus card" id="tips"><div class="kicker">DAY ${day} / ${esc(c.topic)}</div><h2>${lang == "en" ? "Today’s Speaking Focus" : "今日表达重点"}</h2>${c.focus.map((f, j) => `<div class="example"><a href="#p${f.segment}">第 ${f.segment} 段 ↑</a><h3>${esc(f.quote)}</h3><p>${esc(f.tip)}</p>${controls("s" + (j + 1))}</div>`).join("")}
 ${c.gold ? `<div class="example"><strong>今日金句</strong><p>${esc(c.gold)}</p>${ib("star:p" + c.segments.length, "bookmark", "收藏金句所在段")}</div>` : ""}
 <div class="challenge" id="challenge"><h3>脱稿挑战</h3><p>${esc(c.challenge)}</p>${button("record:challenge", "mic", "录制挑战")}${button("self", "book-open", "写自评")}</div></section>
 <div class="end">${button("done", "circle-check", complete(c.id) ? "今日打卡" : "完成练习并打卡", "primary")}<div class="row">${near(-1)}<a href="${base}/library?lang=${lang}">返回目录</a>${near(1)}</div></div></article>
 <aside><div class="card coach"><div class="row"><strong>跟读练习</strong><small>${esc(c.topic)}</small></div><div id="practice"></div></div>
 <div class="card guide"><a class="row" href="#tips"><span>${icon("book-open")} 今日专项练习</span>${icon("chevron-down")}</a><p>${c.duration ? esc(c.voice) + " · " + fmt(c.duration) : "设备朗读 · 正式配音待补"}</p></div></aside></div>
 <div class="dock"><div class="dockbody"><div class="now"><b>${esc(c.title)}</b><small id="at">全文播放</small></div><div class="player">
 ${ib("prev", "skip-back", "上一段")}${ib("play", "play", "播放全文", "round primary")}${ib("next", "skip-forward", "下一段")}
 <small id="elapsed">0:00</small><input id="seek" type="range" aria-label="播放进度" min="0" max="${c.duration || c.segments.length}" step="${c.duration ? 0.01 : 1}" value="0"><small>${c.duration ? fmt(c.duration) : c.segments.length + " 段"}</small>
 <select aria-label="语速" id="rate">${[0.75, 0.9, 1, 1.25, 1.5].map((v) => `<option ${settings.speed == v ? "selected" : ""} value="${v}">${v}×</option>`).join("")}</select>
 ${ib("repeat", "repeat", "循环播放")}${ib("shadow", "ear", "自动跟读")}</div>${button("practice", "mic", "我来读", "recordcall")}</div><div id="mobilePractice"></div></div>`;
}

function textFor(s) {
  return s === "all"
    ? current.title
    : s === "challenge"
      ? current.challenge
      : s[0] === "s"
        ? current.focus[+s.slice(1) - 1].quote
        : current.segments[+s.slice(1) - 1].text;
}
function segment(s) {
  return s.startsWith("p")
    ? +s.slice(1)
    : s.startsWith("s")
      ? current.focus[+s.slice(1) - 1].segment
      : 0;
}
function panel(open = false) {
  if (player?.drill && $("#practice").contains(player.drill)) stop();
  const bestScore = best(current.id, scope);
  const mineReady = clipBlob && scope === clipScope;
  const report = state.events.findLast(
    (e) =>
      e.course === current.id &&
      e.kind === "score" &&
      e.scope === scope &&
      !e.data.imported &&
      e.data.version === current.version,
  );
  const scoreInfo = report ? feedback(report) : "";
  const split = scope === "all" ? aggregate() : "";

  $("#practice").innerHTML =
    `<div class="bigscore">${bestScore < 0 ? "—" : bestScore.toFixed(2)}<small>${labelScope(scope)}最佳 · 目标 ${settings.threshold}</small></div>
 <div class="sample">${esc(textFor(scope))}</div>
 ${
   recording
     ? `<div class="row"><b class="red" id="timer">● 0:00</b>${button("stop", "square", "结束", "stop")}${button("cancel", "x", "取消")}</div>`
     : `<div class="group">${button("record:" + scope, "mic", mineReady ? "重录" : "开始录音", "primary")}${scope === "challenge" ? "" : ib("listen:" + scope, "volume-2", "播放原文")}${scope === "all" ? "" : button("full", "", "全文")}</div>`
 }
 ${
   !recording && mineReady
     ? `<div class="group">${button("mine", "headphones", "回听")}${ib("save", "save", "保存到账号")}${ib("discard", "trash-2", "删除本地录音")}</div>
 ${scope === "challenge" ? button("self", "book-open", "自我评价") : `<button type="button" class="wide" data-cmd="score" ${processing || !state.configured ? "disabled" : ""}>${processing ? "正在评测…" : state.configured ? "提交讯飞评测" : "评测未配置"}</button>`}
 `
     : ""
 }
 ${!recording && clipBlob && !mineReady ? button("resumeClip", "headphones", "回到上次录音 · " + labelScope(clipScope), "wide") : ""}
 ${!recording && !processing ? `<div id="feedback">${scoreInfo}</div>${split}` : ""}<small class="privacy">${!state.configured ? "当前可录音和回听，评分待配置。" : ""}录音默认保留在本页，提交评测时发送给讯飞。仅点击保存后存入账号。</small>`;
  if (
    open &&
    !$("#mobilePractice.open") &&
    (matchMedia("(max-width: 860px)").matches || focused)
  ) {
    $("#mobilePractice").append($("#practice"));
    $("#mobilePractice").classList.add("open");
    $("#mobilePractice").insertAdjacentHTML(
      "afterbegin",
      ib("fold", "chevron-down", "收起面板", "bare fold"),
    );
  }
  playUI();
}
function fold() {
  if ($("#mobilePractice.open")) {
    $(".coach").append($("#practice"));
    $("#mobilePractice").innerHTML = "";
    $("#mobilePractice").classList.remove("open");
  }
}
function highlight(i) {
  if (i === active) return;
  $(".para.active")?.classList.remove("active");
  active = i;
  if (i) {
    let el = $("#p" + i);
    el?.classList.add("active");
    if (settings.scroll && el) {
      let b = el.getBoundingClientRect();
      if (b.top < 45 || b.bottom > innerHeight - 125)
        el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }
}
// Keep the original labels for each entry point (article, practice panel, dock).
const changedButtons = new Map();
function playUI() {
  for (const [el, original] of changedButtons) {
    el.innerHTML = original.html;
    el.title = original.title;
    el.setAttribute("aria-label", original.title);
    el.classList.remove("on");
  }
  changedButtons.clear();
  const action = player?.paused ? "继续" : "暂停";
  const symbol = player?.paused ? "play" : "pause";
  function mark(el, text = false) {
    if (!el) return;
    changedButtons.set(el, { html: el.innerHTML, title: el.title });
    el.innerHTML = icon(symbol) + (text ? action : "");
    el.title = action + " · " + el.title;
    el.setAttribute("aria-label", el.title);
    el.classList.add("on");
  }
  const s = player?.scope;
  if (s) {
    for (const el of $$(`button[data-cmd="listen:${s}"]`)) mark(el);
    if (repeating) mark($(`button[data-cmd="loop:${s}"]`));
  } else if (player?.drill) mark(player.drill, true);
  else if (player?.audio === mine) mark($("[data-cmd=mine]"), true);

  let title = "全文播放";
  if (player?.drill)
    title = player.drill.dataset.cmd.startsWith("drill:words")
      ? "字词示范"
      : "原句示范";
  else if (player?.audio === mine) title = "录音回听";
  else if (s && s !== "all") title = labelScope(s);
  $("#at").textContent =
    (player?.paused ? "已暂停 · " : shadow && s ? "自动跟读 · " : "") + title;
  $("[data-cmd=practice]").innerHTML =
    icon("mic") + (recording ? "录音中" : "我来读");
  const p = $("[data-cmd=play]");
  p.innerHTML = icon(player ? symbol : "play");
  p.title = player ? action : "播放" + labelScope("all");
  p.setAttribute("aria-label", p.title);
  $("[data-cmd=repeat]").classList.toggle("on", repeating);
  $("[data-cmd=shadow]").classList.toggle("on", shadow);
}
function stop() {
  clearTimeout(loopTimer);
  cancelAnimationFrame(interval);
  const old = player;
  player = null;
  if (old?.audio) {
    old.audio.onended = old.audio.onpause = old.audio.onplay = null;
    old.audio.pause();
  }
  if (old?.utter) {
    old.utter.onend = old.utter.onerror = null;
    window.speechSynthesis.cancel();
    if (window.speechSynthesis.paused) window.speechSynthesis.resume();
  }
  if (current && $("#at")) playUI();
}

// Only switching sources or finishing a track should discard its position.
async function togglePlayback() {
  const track = player;
  track.paused = !track.paused;
  playUI();
  if (track.utter) {
    if (track.paused) window.speechSynthesis.pause();
    else window.speechSynthesis.resume();
  } else if (track.paused) {
    cancelAnimationFrame(interval);
    track.position = track.audio.currentTime;
    track.audio.pause();
    if (track.audio === sound) timeUI();
  } else {
    // WebKit can report the previous seek position just after pausing.
    if (Math.abs(track.audio.currentTime - track.position) > 0.03)
      track.audio.currentTime = track.position;
    await playAudio(track);
  }
}
async function playAudio(track) {
  player = track;
  const { audio } = track;
  audio.onpause = () => {
    if (player !== track || track.paused || !audio.paused || audio.ended)
      return;
    track.position = audio.currentTime;
    track.paused = true;
    cancelAnimationFrame(interval);
    playUI();
  };
  audio.onplay = () => {
    if (player !== track || !track.paused || audio.paused) return;
    track.paused = false;
    playUI();
    if (audio === sound) tick();
  };
  audio.onended = () => {
    if (player !== track || !audio.ended) return;
    if (track.scope) endpart();
    else stop();
  };
  playUI();
  try {
    await audio.play();
    if (player === track && !track.paused && audio === sound) {
      cancelAnimationFrame(interval);
      tick();
    }
  } catch (err) {
    if (player !== track || track.paused || err.name === "AbortError") return;
    stop();
    toast("音频无法播放，请重试");
  }
}
let dragging = false,
  lastPaint = -1;
function timeUI() {
  const t = sound.currentTime;
  if (!dragging && Math.abs(lastPaint - t) > 0.075) {
    $("#seek").value = t;
    if (Math.floor(lastPaint) !== Math.floor(t))
      $("#elapsed").textContent = fmt(t);
    lastPaint = t;
  }
  const s = current.segments.find((s) => t >= s.start && t < s.end);
  if (s) highlight(s.id);
}
function endpart() {
  const was = player.scope;
  stop();
  if (shadow && was?.startsWith("p")) {
    const i = segment(was),
      s = current.segments[i - 1];
    $("#at").textContent = "轮到你了 · 第 " + i + " 段";
    loopTimer = setTimeout(
      () => {
        if (repeating || i < current.segments.length)
          listen(repeating ? was : "p" + (i + 1));
        else finishPlayback();
      },
      1000 *
        (s.end
          ? (s.end - s.start) / settings.speed
          : Math.max(3, s.text.length / (lang === "zh" ? 4 : 14))),
    );
  } else if (repeating) listen(was);
  else finishPlayback(was);
}
function finishPlayback(was) {
  if (was === "all" || sound.ended) {
    $("#seek").value = 0;
    $("#elapsed").textContent = "0:00";
    lastPaint = -1;
  }
  highlight(0);
  playUI();
}
function reachedBoundary() {
  return player?.end != null && sound.currentTime >= player.end - 0.016;
}
function tick() {
  if (sound.paused || player?.audio !== sound) return;
  timeUI();
  if (reachedBoundary()) return endpart();
  interval = requestAnimationFrame(tick);
}
sound.ontimeupdate = () => {
  if (document.hidden && !sound.paused && reachedBoundary()) endpart();
};
function speak(track, text, done) {
  if (!window.speechSynthesis) return toast("当前浏览器没有设备朗读功能");
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = lang === "en" ? "en-US" : "zh-CN";
  utter.rate = settings.speed;
  player = track;
  track.utter = utter;
  utter.onend = () => {
    if (player?.utter === utter) done();
  };
  utter.onerror = () => {
    if (player?.utter !== utter) return;
    stop();
    toast("设备语音不可用，请检查系统语言包");
  };
  playUI();
  window.speechSynthesis.speak(utter);
}
function speakLesson(s, i) {
  const part = s === "all" ? current.segments[i - 1] : null;
  highlight(part ? i : segment(s));
  if (!current.duration) {
    $("#seek").value = i - 1;
    $("#elapsed").textContent = "第 " + i + " 段";
  }
  speak({ scope: s }, part ? part.text : textFor(s), () => {
    if (s === "all" && i < current.segments.length) speakLesson(s, i + 1);
    else endpart();
  });
}
async function listen(s, from = null) {
  if (recording || processing) return toast("请先结束录音或评测");
  stop();
  if (s !== scope) {
    scope = s;
    panel();
  }
  const n = segment(s) || 1;
  const focus = s.startsWith("s") && current.focus[+s.slice(1) - 1];
  if (focus?.track) {
    phrase.src =
      base +
      "/api/focus/" +
      current.id +
      "/" +
      s.slice(1) +
      "?v=" +
      current.version;
    phrase.playbackRate = settings.speed;
    highlight(n);
    return playAudio({ scope: s, audio: phrase });
  }
  const part = current.segments[n - 1];
  if (!current.duration || (focus && part.text !== focus.quote)) {
    if (current.duration) toast("短语单独朗读使用设备语音，原声可听对应段落");
    return speakLesson(s, from ?? n);
  }
  sound.currentTime = from ?? (s === "all" ? 0 : part.start);
  sound.playbackRate = settings.speed;
  return playAudio({
    scope: s,
    audio: sound,
    end: s === "all" ? null : part.end,
  });
}
function clearClip() {
  if (clipUrl) URL.revokeObjectURL(clipUrl);
  clipBlob = null;
  clipUrl = null;
  clipScope = null;
  mine.removeAttribute("src");
}
async function startRecording(s) {
  if (processing || recording) return;
  stop();
  shadow = repeating = false;
  highlight(0);
  playUI();
  if (clipBlob && !confirm("开始新录音会替换本页未保存的录音，继续吗？"))
    return;
  if (!navigator.mediaDevices?.getUserMedia)
    return toast("请使用 HTTPS 并允许访问麦克风");
  processing = true;
  try {
    recording = await recorder();
    clearClip();
    scope = s;
    begin = Date.now();
    panel(true);
    clockHandle = setInterval(() => {
      let seconds = (Date.now() - begin) / 1000;
      if ($("#timer")) $("#timer").textContent = "● " + fmt(seconds);
      if (seconds > 598) stopRecording();
    }, 250);
  } catch (err) {
    toast(
      err.name === "NotAllowedError"
        ? "请在浏览器设置中允许使用麦克风"
        : err.name === "NotFoundError"
          ? "没有检测到麦克风"
          : "麦克风暂时不可用，请检查设备",
    );
  } finally {
    processing = false;
  }
}
async function stopRecording(cancel = false) {
  if (!recording) return;
  clearInterval(clockHandle);
  const rec = recording;
  recording = null;
  processing = true;
  try {
    if (cancel) rec.stop();
    else {
      clipBlob = await rec.finish();
      clipScope = scope;
      mine.src = clipUrl = URL.createObjectURL(clipBlob);
      log("practice");
    }
  } catch (e) {
    toast(e.message);
  } finally {
    processing = false;
    panel();
  }
}
function aggregate() {
  const totals = current.segments.map((s) => ({
    score: best(current.id, "p" + s.id),
    weight:
      lang === "zh"
        ? (s.text.match(/[一-龥]/g) || []).length
        : s.text.split(/\s+/).length,
  }));
  let sum = 0,
    n = 0,
    total = 0,
    missing = [];
  totals.forEach((t, i) => {
    total += t.weight;
    if (t.score >= 0) {
      n += t.weight;
      sum += t.score * t.weight;
    } else missing.push(i + 1);
  });
  if (!n) return "";
  const progress =
    n === total
      ? "分段最佳加权 " + (sum / n).toFixed(2) + " 分"
      : "未完成 · " + Math.floor((n / total) * 100) + "% 已覆盖";
  return `<details class="weighted"><summary>${progress}</summary>本站按各段历史最佳与${lang === "zh" ? "汉字" : "英文词"}数加权，与整篇评测分分列。${missing.length ? "待评段落 " + missing.join("、") : ""}</details>`;
}
const positions = new WeakMap();
function aligned(e) {
  if (!positions.has(e)) positions.set(e, matchWords(current, e));
  return positions.get(e);
}
function annotation(s) {
  const latest = state.events.findLast(
    (e) =>
      e.kind === "score" &&
      e.course === current.id &&
      !e.data.imported &&
      e.data.version === current.version &&
      (e.scope === "p" + s.id || e.scope === "all"),
  );
  if (!latest) return esc(s.text);
  let html = "",
    cursor = 0;
  for (const { word, hit } of aligned(latest)) {
    if (hit?.segment !== s.id || !needsReview(word, settings.threshold))
      continue;
    const end = hit.offset + hit.end - hit.start;
    html +=
      esc(s.text.slice(cursor, hit.offset)) +
      '<mark title="' +
      esc(word.issue || points(word.score)) +
      '">' +
      esc(s.text.slice(hit.offset, end)) +
      "</mark>";
    cursor = end;
  }
  return html + esc(s.text.slice(cursor));
}
const dimensions = {
  accuracy: ["准确度", "先听清易错词，再把它放回原句跟读。"],
  standard: ["标准度", "对照示范，比较元音和词尾辅音的发音。"],
  phone: ["声韵", "挑一个不熟的字，先分开读声母和韵母，再合起来。"],
  tone: ["声调", "先听单字的音高变化，再跟着原句读一遍。"],
  fluency: ["流利度", "在标点处换气，试着把同一意群连起来读。"],
  integrity: ["完整度", "对照原文回听录音，先检查漏读和重复的地方。"],
};
const points = (n) => (n == null ? "不可用" : Number(n.toFixed(2)).toString());
function wordLabel(w) {
  const symbol = w.symbol?.match(/^[a-züv]+[0-5]$/i)
    ? " · " + w.symbol.replace(/0$/, "5")
    : "";
  return (
    "<b>" +
    esc(w.text === "i" ? "I" : w.text) +
    "</b>" +
    esc(symbol) +
    (w.score != null ? " · " + points(w.score) + " 分" : "") +
    (w.issue ? ' <span class="issue">' + esc(w.issue) + "</span>" : "")
  );
}
function syllables(w) {
  return w.syllables?.length
    ? "<small>音节分　" +
        w.syllables
          .map((x) => "第 " + x.index + " 音节 " + points(x.score))
          .join("　") +
        "</small>"
    : "";
}
function drillButton(type, key, label, text) {
  if (typeof key !== "string" || !/^[a-f0-9]{16}$/.test(key)) key = null;
  if (!key && !window.speechSynthesis) return "";
  const title = label + " · " + text + (key ? "" : "（设备朗读）");
  return button(
    "drill:" + type + "-" + (key || "device"),
    "volume-2",
    label + (key ? "" : " · 设备"),
    "drill",
    title,
  );
}
function retry({ word: w, hit }, source) {
  const lang = source.lang;
  const text = hit?.sentence.text,
    key = normalize(w.text);
  const tracks = source.pronunciations || {};
  const audio =
    tracks[key + (w.symbol || "").replace(/0$/, "5")] || tracks[key];
  const quote = hit
    ? esc(text.slice(0, hit.start)) +
      "<mark>" +
      esc(text.slice(hit.start, hit.end)) +
      "</mark>" +
      esc(text.slice(hit.end))
    : "";
  return `<div class="retry">
    <div class="word-line">${wordLabel(w)}</div>${syllables(w)}
    ${hit ? `<p class="context" lang="${lang}">${quote}</p>` : "<small>未能唯一定位原句</small>"}
    ${source === current ? `<div class="drills">${drillButton("words", audio, lang === "en" ? "听单词" : "听单字", w.text)}
    ${hit ? drillButton("sentences", hit.sentence.track, "听原句", text) : ""}</div>` : ""}
  </div>`;
}
function feedback(e, lesson = current) {
  const lang = lesson.lang;
  const quick = lesson !== current;
  const renderRetry = (row) => retry(row, lesson);
  const v = e.data,
    pass = v.total >= settings.threshold,
    zh = lang === "zh";
  const rows = quick ? matchWords(lesson, e) : aligned(e),
    review = rows.filter((r) => needsReview(r.word, settings.threshold));
  const keys = zh
    ? ["phone", "tone", "fluency", "integrity"]
    : ["accuracy", "standard", "fluency", "integrity"];
  const lowest = keys
    .filter((k) => v[k] != null && v[k] < settings.threshold)
    .sort((a, b) => v[a] - v[b])[0];
  const advice = lowest
    ? dimensions[lowest][1]
    : review.length
      ? "先听标出的字词，再跟着原句连读两遍。"
      : "";
  const count = review.length;
  const sub = v.sentences || [];
  const source = sub.length && !quick ? matchSentences(lesson, e) : [];
  return `<div class="result">
  <small>讯飞评测 · ${quick ? "按转写稿评分 · 目标 " + settings.threshold + " 分 · " : ""} ${esc(new Date(e.ts).toLocaleString("zh-CN"))}</small>
  <strong>${pass ? "已达标" : "继续练习"} · ${points(v.total)} 分</strong>
  <div class="metrics">${keys.map((k) => `<div><span>${dimensions[k][0]}</span><b>${points(v[k])}</b></div>`).join("")}</div>
  ${quick ? `<small>完整度反映录音与转写稿的吻合程度。评分不涉及内容、逻辑或观点。缺失项显示为不可用。</small>` : ""}
  ${advice ? `<p class="advice"><b>本站练习建议</b>　${advice}</p>` : ""}
  ${
    count
      ? `<h3>建议重练 · ${count} 处</h3>${review.slice(0, 3).map(renderRetry).join("")}
    ${count > 3 ? `<details><summary>其余 ${count - 3} 处重练建议</summary>${review.slice(3).map(renderRetry).join("")}</details>` : ""}`
      : ""
  }
  ${
    sub.length
      ? `<details ${quick ? "open" : ""}><summary>${zh ? "分句" : "逐句"}评分 · ${sub.length} 句</summary>${sub
          .map(
            (s, i) =>
              `<div class="sentence-score"><b>${i + 1}. ${esc(s.text)}</b>${s.total != null ? " · " + points(s.total) + " 分" : ""}<small>${keys
                .filter((k) => s[k] != null)
                .map((k) => dimensions[k][0] + " " + points(s[k]))
                .join(
                  "　",
                )}</small>${source[i]?.track ? drillButton("sentences", source[i].track, "听原句", source[i].text) : ""}</div>`,
          )
          .join("")}</details>`
      : ""
  }
  ${
    rows.length
      ? `<details ${quick ? "open" : ""}><summary>${zh ? "逐字反馈" : "逐词反馈"} · ${rows.length} ${zh ? "字" : "词"}</summary>
  <small>${zh ? "拼音数字 1–4 表示声调，5 表示轻声。" : ""}只列出讯飞返回的分数和错误标记。</small>
  ${rows.map(({ word }) => `<div class="unit">${wordLabel(word)}${syllables(word)}</div>`).join("")}</details>`
      : "<small>本次没有可用的字词明细。</small>"
  }
  </div>`;
}

async function playDrill(id, el) {
  if (player?.drill === el) return togglePlayback();
  stop();
  highlight(0);
  const [kind, key] = id.split("-");
  if (key === "device") {
    const part = el
      .closest(".retry")
      .querySelector(kind === "words" ? ".word-line b" : ".context");
    return speak({ drill: el }, part.textContent, stop);
  }
  const audio = new Audio(base + "/api/drill/" + kind + "/" + key);
  audio.playbackRate = settings.speed;
  return playAudio({ audio, drill: el });
}
modal.addEventListener("close", () => {
  if (player?.drill && modal.contains(player.drill)) stop();
});
async function score() {
  if (!clipBlob || scope !== clipScope || processing) return;
  const cs = scope;
  processing = true;
  stop();
  panel();
  try {
    const e = await api(
      "score?cid=" + current.id + "&scope=" + cs,
      "POST",
      clipBlob,
    );
    state.events.push(e);
    processing = false;
    panel();
    const container = $("#mobilePractice.open") || $("aside");
    if (container)
      container.scrollTop +=
        $("#feedback").getBoundingClientRect().top -
        container.getBoundingClientRect().top -
        12;
    for (const s of current.segments)
      $("#p" + s.id + " p").innerHTML = annotation(s);
    $$(".actions").forEach((node) => {
      const range = node.dataset.range;
      if (range === e.scope) node.outerHTML = controls(range);
    });
  } catch (e) {
    processing = false;
    panel();
    toast(e.message);
  }
}
function study() {
  const { days, done, minutes, streak } = stats(lang),
    ev = events(lang),
    scores = ev.filter((e) => e.kind === "score" && !e.data.imported);
  const week = ev.filter((e) => e.ts > Date.now() - 604800000),
    favoritesList = [...favorites(lang).values()];
  const shortcut = (e) =>
    `<a href="${link(e.course)}#${e.scope}">${esc(byId(e.course)?.title)} · ${labelScope(e.scope)}</a>`;
  const weak = scores.flatMap((e) =>
    (e.data.words || [])
      .filter(
        (w) => w.issue || (w.score != null && w.score < settings.threshold),
      )
      .map((w) => ({ ...e, word: w.text })),
  );
  const clips = state.clips.filter((e) => e.course.startsWith(lang));
  return `<div class="row section"><h1>学习中心</h1>${tabs()}</div><div class="stats card">${[
    [done.size + "/30", "完成课程"],
    [streak, "连续练习天数"],
    [minutes, "练习分钟"],
    [scores.length, "有效评测"],
  ]
    .map(([n, l]) => `<div><b>${n}</b><small>${l}</small></div>`)
    .join("")}</div>
 <div class="pair section"><div class="card"><h3>近 30 天 · 打卡日历</h3><div class="days">${Array.from(
   { length: 30 },
   (_, i) => {
     const d = new Date();
     d.setDate(d.getDate() - 29 + i);
     return `<span title="${ymd(d)}" class="${days.has(ymd(d)) ? "filled" : ""}">${d.getDate()}</span>`;
   },
 ).join("")}</div><small>着色日期为练习日，最右下方为今天</small></div>
 <div class="card"><h3>本周报告 · 近 7 天</h3><p>练习了 ${new Set(week.filter((e) => ["practice", "done", "score"].includes(e.kind)).map((e) => e.course)).size} 课，累计 ${Math.round(week.filter((e) => e.kind === "time").reduce((n, e) => n + e.data.seconds, 0) / 60)} 分钟。</p><h3>30 课总结</h3><p>已完成 ${done.size} 课，全文达标 ${state.catalog.filter((c) => c.lang === lang && best(c.id) >= settings.threshold).length} 课。${done.size === 30 ? "恭喜完成本轮学习！" : "还剩 " + (30 - done.size) + " 课。"}</p></div></div>
 <div class="card section"><h3>进步曲线 · 最近 30 次有效评测</h3>${
   scores.length
     ? `<div class="bars">${scores
         .slice(-30)
         .map(
           (e) =>
             `<div style="height:${Math.max(1, e.data.total)}%" title="${ymd(e.ts)} · ${e.data.total} 分"></div>`,
         )
         .join("")}</div>`
     : "<p>提交朗读评测后，这里会记录每一次进步。</p>"
 }</div>
 ${[
   ["收藏", favoritesList.map(shortcut)],
   ["易错字词", weak.map((e) => esc(e.word) + "　" + shortcut(e))],
   [
     "录音",
     clips.map(
       (e) =>
         `<div>${shortcut(e)} · ${ymd(e.ts)}<audio controls preload="none" src="${base}/api/clips/${e.id}"></audio></div>${ib("delete:" + e.id, "trash-2", "删除录音")}`,
     ),
   ],
   [
     "评测历史",
     ev
       .filter((e) => e.kind === "score")
       .map(
         (e) =>
           shortcut(e) +
           "　" +
           e.data.total +
           " 分 " +
           (e.data.imported ? "（导入记录）" : ymd(e.ts)),
       ),
   ],
   [
     "自我评价",
     ev
       .filter((e) => e.kind === "self")
       .map((e) => shortcut(e) + "　" + esc(e.data.note)),
   ],
 ]
   .map(
     ([title, items]) =>
       `<details class="card section"><summary>${title} · ${items.length}</summary>${
         items.length
           ? items
               .reverse()
               .map((html) => `<div class="entry">${html}</div>`)
               .join("")
           : "<p>暂时没有记录</p>"
       }</details>`,
   )
   .join("")}`;
}
function form() {
  return `<div class="options">${[
    ["size", "正文字号", 16, 32, 1],
    ["spacing", "行距", 1.4, 2.5, 0.05],
    ["threshold", "达标线", 1, 100, 1],
  ]
    .map(
      ([k, t, min, max, step]) =>
        `<label>${t}<output>${settings[k]}</output><input type="range" data-pref="${k}" value="${settings[k]}" min="${min}" max="${max}" step="${step}"></label>`,
    )
    .join("")}${[
    ["scroll", "自动滚动"],
    ["translate", "英语译文"],
    ["dark", "深色主题"],
  ]
    .map(
      ([k, t]) =>
        `<label class="row">${t}<input type="checkbox" data-pref="${k}" ${settings[k] ? "checked" : ""}></label>`,
    )
    .join("")}</div>`;
}
function preferences() {
  return `<div class="narrow"><h1>个人设置</h1><div class="card"><h3>${esc(state.name)} · 阅读和练习</h3>${form()}</div><div class="card section"><h3>学习数据</h3><p>导出学习记录及偏好设置，录音另行保存在账号内。导入的外部成绩仅供回顾。</p><div class="group">${button("export", "download", "导出")}${button("import", "upload", "导入")}<input hidden type="file" accept=".json" id="import"></div></div>${button("logout", "log-out", "退出登录", "wide section")}</div>`;
}

async function act(cmd, el) {
  const [a, s] = cmd.split(":");
  if (processing && !["close", "fold"].includes(a))
    return toast("请等待当前操作完成");
  if (recording && !["stop", "cancel", "practice", "fold"].includes(a))
    return toast("录音中，请先停止录音");
  switch (a) {
    case "close":
      modal.close();
      break;
    case "show": {
      const p = $("[name=password]");
      p.type = p.type === "text" ? "password" : "text";
      el.innerHTML = icon(p.type === "text" ? "eye-off" : "eye");
      break;
    }
    case "theme":
      await setPrefs({ dark: !settings.dark });
      el.innerHTML = icon(settings.dark ? "sun" : "moon");
      break;
    case "switch":
      lang = s;
      history.replaceState(null, "", "?lang=" + s);
      $("#content").innerHTML =
        location.pathname.slice(base.length) === "/library"
          ? library()
          : study();
      break;
    case "format":
      dialog("阅读设置", form());
      break;
    case "translation":
      await setPrefs({ translate: !settings.translate });
      $("#reading").classList.toggle("translations", settings.translate);
      el.classList.toggle("on", settings.translate);
      break;
    case "focus":
      focused = !focused;
      document.body.classList.toggle("focused", focused);
      el.innerHTML = icon(focused ? "minimize" : "maximize");
      if (!focused && innerWidth > 860) fold();
      break;
    case "drill":
      await playDrill(s, el);
      break;
    case "loop":
    case "listen":
      if (player?.scope === s && (a === "listen" || repeating))
        return togglePlayback();
      shadow = false;
      repeating = a === "loop";
      await listen(s);
      break;
    case "full":
      shadow = repeating = false;
      stop();
      finishPlayback();
      $("#seek").value = 0;
      $("#elapsed").textContent = "0:00";
      lastPaint = -1;
      scope = "all";
      panel();
      break;
    case "play":
      if (player) return togglePlayback();
      await listen(
        shadow ? "p" + (active || 1) : "all",
        shadow
          ? null
          : current.duration
            ? Number($("#seek").value) >= current.duration
              ? 0
              : Number($("#seek").value)
            : 1,
      );
      break;
    case "prev":
    case "next":
      await listen(
        "p" +
          Math.max(
            1,
            Math.min(
              current.segments.length,
              (active || 0) + (a === "prev" ? -1 : 1),
            ),
          ),
      );
      break;
    case "repeat":
      repeating = !repeating;
      playUI();
      toast(repeating ? "已开启循环" : "已关闭循环");
      break;
    case "shadow":
      shadow = !shadow;
      repeating = false;
      if (shadow) {
        toast("听完一段，留出时间跟读");
        await listen("p" + (active || 1));
      } else {
        stop();
        finishPlayback();
      }
      break;
    case "star":
      log("favorite", s, { on: !saved(s) });
      $$(`[data-cmd="star:${s}"]`).forEach((x) =>
        x.classList.toggle("on", saved(s)),
      );
      toast(saved(s) ? "已收藏" : "已取消收藏");
      break;
    case "practice":
      if (recording || clipBlob) panel(true);
      else await startRecording(scope);
      break;
    case "fold":
      if (recording) return toast("请先结束录音");
      fold();
      break;
    case "record":
      await startRecording(s);
      break;
    case "stop":
      await stopRecording();
      break;
    case "cancel":
      await stopRecording(true);
      break;
    case "resumeClip":
      stop();
      scope = clipScope;
      panel(true);
      break;
    case "mine":
      if (player?.audio === mine) return togglePlayback();
      stop();
      await playAudio({ audio: mine });
      break;
    case "save":
      el.disabled = true;
      try {
        await api(
          "clips?cid=" + current.id + "&scope=" + clipScope,
          "POST",
          clipBlob,
        );
        toast("已保存到学习中心");
      } finally {
        el.disabled = false;
      }
      break;
    case "discard":
      stop();
      clearClip();
      panel();
      break;
    case "score":
      await score();
      break;
    case "history": {
      const h = state.events.filter(
        (e) =>
          e.kind === "score" &&
          !e.data.imported &&
          e.scope === s &&
          e.course === current.id &&
          e.data.version === current.version,
      );
      dialog("最近评测", h.reverse().slice(0, 5).map((e) => feedback(e)).join(""));
      break;
    }
    case "done":
      if (
        !state.events.some(
          (e) =>
            ["practice", "score", "self"].includes(e.kind) &&
            e.course === current.id &&
            ymd(e.ts) === today(),
        )
      )
        return toast("先完成一次朗读或脱稿练习，再打卡");
      if (
        !state.events.some(
          (e) =>
            e.kind === "done" &&
            e.course === current.id &&
            ymd(e.ts) === today(),
        )
      )
        log("done", "all");
      dialog(
        "今天练完了",
        `<p>已打卡。你可以继续下一课，也可以到学习中心回顾练习。</p><a class="primary" href="${base}/study?lang=` +
          lang +
          '">查看学习中心</a>',
      );
      break;
    case "self":
      dialog(
        "脱稿自评",
        '<p>哪些地方说得清楚？哪一句还可以换种说法？</p><textarea id="note" maxlength="400" rows="4" placeholder="记下下次要练的地方"></textarea>' +
          button("note", "check", "保存自评", "primary"),
      );
      break;
    case "note":
      if ($("#note").value.trim()) {
        log("self", "challenge", { note: $("#note").value.trim() });
        modal.close();
        toast("已记入学习中心");
      }
      break;
    case "logout":
      await sync();
      await api("logout", "POST");
      location.replace(base + "/");
      break;
    case "delete":
      if (confirm("删除这条已保存的录音？")) {
        await api("clips/" + s, "DELETE");
        state.clips = state.clips.filter((c) => c.id !== s);
        $("#content").innerHTML = study();
      }
      break;
    case "export": {
      const url = URL.createObjectURL(
        new Blob(
          [JSON.stringify({ version: 1, events: state.events, settings })],
          { type: "application/json" },
        ),
      );
      const a = document.createElement("a");
      a.href = url;
      a.download = "Speak30-" + today() + ".json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      break;
    }
    case "import":
      $("#import").click();
      break;
  }
}
function onError(e) {
  toast(e.message || "操作失败，请重试");
}
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-cmd]");
  if (el && !el.disabled) act(el.dataset.cmd, el).catch(onError);
});
document.addEventListener("change", async (e) => {
  let el = e.target;
  try {
    if (el.dataset.pref) {
      await setPrefs({
        [el.dataset.pref]: el.type === "checkbox" ? el.checked : +el.value,
      });
      $("#reading")?.classList.toggle("translations", settings.translate);
    }
    if (el.id === "rate") {
      sound.playbackRate = phrase.playbackRate = +el.value;
      await setPrefs({ speed: +el.value });
      if (player?.drill && player.audio) player.audio.playbackRate = +el.value;
      if (player?.utter && player.scope && !player.paused)
        await listen(player.scope, active);
    }
    if (el.id === "import" && el.files[0]) {
      const doc = JSON.parse(await el.files[0].text());
      if (doc.version !== 1 || !Array.isArray(doc.events))
        throw Error("请选择 Speak30 导出的文件");
      if (
        confirm("合并 " + doc.events.length + " 条学习记录，并恢复对应设置？")
      ) {
        const r = await api("import", "POST", doc.events);
        if (doc.settings) await setPrefs(doc.settings);
        await boot();
        toast("新增 " + r.count + " 条记录");
      }
    }
  } catch (err) {
    onError(err);
  }
});
document.addEventListener("input", (e) => {
  const el = e.target;
  if (el.dataset.pref && el.type === "range")
    el.previousElementSibling.value = el.value;
});
document.addEventListener("keydown", (e) => {
  if (e.target.matches("p[data-cmd]") && e.key === "Enter") e.target.click();
  if (
    current &&
    e.code === "Space" &&
    !modal.open &&
    !e.target.closest("input,select,textarea,button,a")
  ) {
    e.preventDefault();
    act("play").catch(onError);
  }
});
function flush() {
  if (practiced) {
    log("time", "all", { seconds: practiced });
    practiced = 0;
  }
}
function bindRoom() {
  if (current.duration) {
    sound.preload = "none";
    sound.src = base + "/api/audio/" + current.id + "?v=" + current.version;
  }
  $("#seek").onpointerdown = () => {
    dragging = true;
  };
  for (const event of ["pointerup", "pointercancel", "blur"])
    window.addEventListener(event, () => {
      dragging = false;
      lastPaint = -1;
    });
  $("#seek").onchange = (e) => {
    if (recording) return;
    shadow = false;
    repeating = false;
    listen(
      "all",
      current.duration
        ? +e.target.value
        : Math.min(current.segments.length, 1 + Number(e.target.value)),
    ).catch(onError);
  };
  panel();
  log("start", "all");
  setInterval(() => {
    if (
      recording ||
      (player && !player.paused && (player.utter || !player.audio.paused))
    ) {
      practiced++;
      if (practiced >= 15) flush();
    }
  }, 1000);
  if (location.hash) {
    const hash = location.hash.slice(1);
    if (/^s[1-9]/.test(hash)) $("#tips")?.scrollIntoView();
    else document.getElementById(hash)?.scrollIntoView();
  }
}
window.addEventListener("pagehide", () => {
  if (!current) return;
  flush();
  stop();
  recording?.stop();
  recording = null;
  clearInterval(clockHandle);
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted) location.reload();
});
window.addEventListener("resize", () => {
  if (current && !focused && innerWidth > 860) fold();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    flush();
    if (recording) stopRecording().catch(onError);
  }
});
async function boot() {
  const path = location.pathname.slice(base.length);
  const query = /^\/(en|zh)\/\d\d$/.test(path)
    ? "?lesson_id=" + path.slice(1).replace("/", "-")
    : "";
  try {
    state = await api("session" + query);
    if (state.signedIn === false) {
      state = null;
      login();
      return;
    }
  } catch (e) {
    if (e.status === 401) {
      login();
      return;
    }
    throw e;
  }
  settings = state.settings;
  prefs();
  try {
    const pending = (await cache("getAll")).filter(
      (e) => e.owner === state.name && !state.events.some((v) => v.id === e.id),
    );
    state.events.push(...pending);
    sync();
  } catch {}
  lang = new URL(location.href).searchParams.get("lang") === "zh" ? "zh" : "en";
  current = state.lesson;
  document.title =
    (current?.title ||
      { "/study": "学习中心", "/settings": "设置", "/library": "课程" }[path] ||
      "双语练习") + " · Speak30";
  shell.innerHTML =
    nav() +
    '<main id="content" class="wrap">' +
    (current
      ? room()
      : path === "/study"
        ? study()
        : path === "/library"
          ? library()
          : path === "/settings"
            ? preferences()
            : home()) +
    "</main>";
  if (current) bindRoom();
  else if (path === "/") {
    mountQuick($("#content"), { api, icon, fmt, state, feedback });
  }
}
boot().catch((e) => {
  shell.innerHTML = `<main class="narrow"><h2>加载失败</h2><a href="${base}/">重新打开</a></main>`;
  onError(e);
});
