import { recorder } from "./recorder.js";

export function mountQuick(parent, { api, icon, fmt, state, feedback }) {
  const box = document.createElement("section");
  box.className = "card quick";
  box.id = "quick";
  box.setAttribute("aria-labelledby", "quick-title");
  const canScore = state.configured && state.transcription;
  const notice = canScore
    ? "结束后，本站自动转写，再将录音和转写稿发送给讯飞评测。取消录音不会发送。"
    : state.transcription
      ? "讯飞评测未配置。结束后，本站会自动转写，可回听和核对文字。"
      : "自动转写未配置。录音可在本页回听。";
  box.innerHTML = `
    <div class="quick-top">
      <div>
        <h2 id="quick-title">脱稿评测</h2>
        <small>自由说一段，约 3 分钟自动结束。录音和结果不存入账号。</small>
      </div>
      <div class="tabs" role="group" aria-label="录音语言">
        <button type="button" data-lang="zh">普通话</button>
        <button type="button" data-lang="en">英语</button>
      </div>
      <div class="quick-actions">
        <button type="button" class="primary" id="quick-start"></button>
        <button type="button" class="stop" id="quick-end">${icon("square")}${canScore ? "结束并评测" : "结束录音"}</button>
        <button type="button" id="quick-cancel">取消</button>
      </div>
    </div>
    <small class="quick-privacy">${notice}</small>
    <div class="quick-status" role="status"></div>
    <div id="quick-clip" hidden>
      <audio controls preload="metadata" aria-label="回听本次录音"></audio>
      <button type="button" id="quick-clear">${icon("trash-2")}删除录音</button>
    </div>
    <div id="quick-text" hidden>
      <label for="quick-draft">转写稿 · 请回听核对${state.configured ? "，有误可修改后重评" : ""}</label>
      <textarea id="quick-draft" rows="3" maxlength="5000" spellcheck="false" autocomplete="off"></textarea>
    </div>
    <button type="button" id="quick-retry" hidden></button>
    <div id="quick-report"></div>`;
  parent.prepend(box);
  const get = (q) => box.querySelector(q);
  const start = get("#quick-start"),
    end = get("#quick-end"),
    cancel = get("#quick-cancel"),
    status = get(".quick-status"),
    clear = get("#quick-clear"),
    player = get("audio"),
    draft = get("textarea"),
    retry = get("#quick-retry"),
    report = get("#quick-report"),
    languages = box.querySelectorAll("[data-lang]");
  let lang = "zh",
    recording,
    timer,
    clip,
    busy = false,
    closed = false,
    opening = false;

  function render(message, error = false) {
    const live = Boolean(recording);
    status.classList.toggle("red", error || live);
    status.textContent = message;
    for (const el of languages) {
      el.disabled = live || busy;
      el.classList.toggle("chosen", el.dataset.lang === lang);
      el.setAttribute("aria-pressed", String(el.dataset.lang === lang));
    }
    start.innerHTML = icon("mic") + (clip ? "重新录音" : "开始录音");
    start.hidden = live;
    start.disabled = busy;
    end.hidden = cancel.hidden = !live;
    get("#quick-clip").hidden = !clip || live || opening;
    clear.disabled = draft.disabled = busy;
    report.hidden = live || opening || busy;
    draft.lang = lang;
    get("#quick-text").hidden =
      live || opening || !clip || (!draft.value && (!state.configured || busy));
    retry.hidden =
      live ||
      busy ||
      !clip ||
      !(draft.value.trim() ? state.configured : state.transcription);
    retry.textContent = draft.value.trim()
      ? report.hasChildNodes()
        ? "重新评测"
        : "提交讯飞评测"
      : canScore
        ? "转写并评测"
        : "重新转写";
  }
  function discard() {
    player.pause();
    if (player.src) URL.revokeObjectURL(player.src);
    player.removeAttribute("src");
    player.load();
    clip = null;
    draft.value = "";
    report.replaceChildren();
  }
  async function send() {
    if (busy || !clip || closed) return;
    busy = true;
    report.replaceChildren();
    let message,
      failed = false;
    try {
      if (!draft.value.trim()) {
        render("正在自动转写…");
        const result = await api("transcribe?lang=" + lang, "POST", clip);
        if (closed) return;
        draft.value = result.text;
      }
      if (!state.configured) {
        message = "转写完成，讯飞评测未配置。";
        return;
      }
      const text = draft.value.trim();
      if (!text) throw Error("未识别到文字，请检查录音后重试。");
      render("正在等待讯飞评分，所需时间约为录音时长…");
      const form = new FormData();
      form.append("lang", lang);
      form.append("text", text);
      form.append("audio", clip, "speech.wav");
      const data = await api("quick-score", "POST", form);
      if (closed) return;
      report.innerHTML = feedback(
        { scope: "all", ts: Date.now(), data },
        { lang, segments: [{ id: 1, text }] },
      );
      message = "评测完成 · " + data.total.toFixed(2) + " 分";
    } catch (err) {
      failed = true;
      message =
        (err instanceof TypeError
          ? "网络连接失败，请检查网络后重试。"
          : err.message) + " 录音已保留在本页。";
    } finally {
      busy = false;
      render(message, failed);
    }
  }
  start.onclick = async () => {
    if (recording || busy) return;
    if (!navigator.mediaDevices?.getUserMedia)
      return render("请通过 HTTPS 或 localhost 打开并允许使用麦克风。", true);
    player.pause();
    busy = opening = true;
    render("正在打开麦克风…");
    try {
      const rec = await recorder();
      if (closed || document.hidden || !opening) {
        rec.stop();
        return render("已取消录音。");
      }
      recording = rec;
      const began = Date.now();
      render("● 录音中　0:00 / 3:00");
      timer = setInterval(() => {
        const elapsed = (Date.now() - began) / 1000;
        status.textContent = "● 录音中　" + fmt(elapsed) + " / 3:00";
        if (elapsed >= 179) finish(!document.hidden);
      }, 250);
    } catch (err) {
      render(
        err.name === "NotAllowedError"
          ? "请在浏览器中允许使用麦克风，再点开始录音。"
          : "无法打开麦克风，请检查设备和权限。",
        true,
      );
    } finally {
      busy = opening = false;
      render(status.textContent, status.classList.contains("red"));
    }
  };
  async function finish(submit) {
    if (!recording || busy) return;
    busy = true;
    clearInterval(timer);
    const rec = recording;
    recording = null;
    render("正在处理录音…");
    try {
      const wav = await rec.finish();
      if (closed) return;
      discard();
      clip = wav;
      player.src = URL.createObjectURL(wav);
    } catch (err) {
      render(err.message, true);
      return;
    } finally {
      busy = false;
      render(status.textContent, status.classList.contains("red"));
    }
    if (submit && state.transcription) await send();
    else render("录音已保留在本页，尚未发送。");
  }
  end.onclick = () => finish(true);
  cancel.onclick = () => {
    clearInterval(timer);
    recording.stop();
    recording = null;
    render("已取消本次录音，未发送。");
  };
  clear.onclick = () => {
    discard();
    render("已删除本页录音和评测结果。");
  };
  retry.onclick = send;
  draft.oninput = () => {
    report.replaceChildren();
    render("转写稿已修改。" + (state.configured ? "请重新评测。" : ""));
  };
  for (const el of languages)
    el.onclick = () => {
      if (lang === el.dataset.lang) return;
      lang = el.dataset.lang;
      draft.value = "";
      report.replaceChildren();
      render(clip ? "语言已切换，请重新转写。" : "");
    };
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      opening = false;
      if (recording) finish(false);
    }
  });
  window.addEventListener("pagehide", () => {
    closed = true;
    clearInterval(timer);
    recording?.stop();
    recording = null;
    discard();
  });
  render("");
}
