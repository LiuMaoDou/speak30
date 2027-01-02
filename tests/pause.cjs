const { chromium, webkit } = require("playwright");
const fs = require("node:fs");
const assert = require("node:assert/strict");

async function check(engine, width) {
  const base = process.env.BASE || "http://localhost:18732";
  const browser = await engine.launch({
    args:
      engine === chromium
        ? [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
          ]
        : [],
  });
  try {
    const p = await browser.newPage({ viewport: { width, height: 850 } });
    p.setDefaultTimeout(10000);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const headers = { "X-Speak": "1" };
    const login = await p.request.post(base + "/api/login", {
      headers,
      data: {
        name: process.env.TEST_USER,
        password: fs
          .readFileSync(process.env.TEST_PASSWORD_FILE, "utf8")
          .trim(),
      },
    });
    assert.equal(login.status(), 200);
    // Never sync test activity or submit audio. Supply review data in this browser only.
    await p.route("**/api/**", async (route) => {
      const req = route.request();
      if (req.method() !== "GET") return route.fulfill({ json: { ok: true } });
      if (!req.url().includes("/api/session?")) return route.continue();
      const response = await route.fetch();
      const data = await response.json();
      const c = data.lesson;
      data.settings.speed = 1;
      data.settings.scroll = false;
      data.events = [];
      if (c.lang === "en") {
        const text = c.segments[2].sentences[0].text;
        const words = text
          .match(/[a-z]+/gi)
          .map((text) => ({ text, score: 65 }));
        data.events.push({
          kind: "score",
          course: c.id,
          scope: "p3",
          ts: Date.now(),
          data: { total: 65, words, version: c.version },
        });
      }
      return route.fulfill({ response, json: data });
    });
    await p.addInitScript(() => {
      const play = HTMLMediaElement.prototype.play;
      window.media = new Set();
      HTMLMediaElement.prototype.play = function () {
        window.media.add(this);
        window.lastAudio = this;
        window.playAt = this.currentTime;
        return play.call(this);
      };
    });
    const cmd = (c) => p.locator('button[data-cmd="' + c + '"]').first();
    const dock = cmd("play");
    async function cycle(start, pause = start, resume = pause) {
      await start.click();
      await p.waitForFunction(
        () =>
          window.lastAudio &&
          !lastAudio.paused &&
          !lastAudio.seeking &&
          lastAudio.currentTime > playAt + 0.45 &&
          lastAudio.readyState >= 2,
      );

      assert.equal(await dock.getAttribute("aria-label"), "暂停");
      const before = await p.evaluate(() => lastAudio.currentTime);
      await pause.click();
      assert.equal(await dock.getAttribute("aria-label"), "继续");
      await p.waitForTimeout(100);
      const time = await p.evaluate(() => {
        window.pausedAudio = lastAudio;
        return lastAudio.currentTime;
      });
      assert(time >= before - 0.03);
      await p.waitForTimeout(220);
      assert(
        await p.evaluate(
          (t) =>
            [...media].every((a) => a.paused) &&
            Math.abs(lastAudio.currentTime - t) < 0.03,
          time,
        ),
      );
      await resume.click();
      assert(Math.abs((await p.evaluate(() => playAt)) - time) < 0.03);
      await p.waitForFunction((t) => lastAudio.currentTime > t + 0.04, time);
      assert(
        await p.evaluate(
          () =>
            lastAudio === pausedAudio &&
            [...media].filter((a) => !a.paused).length === 1,
        ),
      );
      assert.equal(await dock.getAttribute("aria-label"), "暂停");
    }
    await p.goto(base + "/en/02");
    await cycle(dock);
    await cycle(cmd("listen:p3"), p.locator("#p3 p[data-cmd]"), dock);
    await cycle(cmd("loop:p2"));
    assert.match(await cmd("repeat").getAttribute("class"), /on/);
    await cycle(cmd("listen:s2"));
    await cmd("history:p3").click();
    const drills = p.locator("dialog .retry").first().locator(".drill");
    await cycle(drills.nth(1));
    await drills.nth(0).click();
    await p.waitForFunction(
      () => lastAudio.src.includes("/words/") && !lastAudio.paused,
    );
    await drills.nth(0).click();
    assert.equal(await drills.nth(0).innerText(), "继续");
    await drills.nth(0).click();
    await p.keyboard.press("Escape");
    await p.waitForFunction(() => [...media].every((a) => a.paused));
    if (engine === chromium) {
      await cmd("record:p1").click();
      await p.waitForSelector("#timer");
      await p.waitForTimeout(1500);
      await cmd("stop").click();
      await cycle(cmd("mine"), dock, cmd("mine"));
      await p.waitForFunction(() => lastAudio.ended);
      assert.equal(await cmd("mine").innerText(), "回听");
    }
    for (const lang of ["zh", "yue"]) {
      if (lang === "yue" && !process.env.YUE) continue;
      await p.goto(base + "/" + lang + "/01");
      await cycle(cmd("listen:p1"), dock, cmd("listen:p1"));
      await cmd("listen:p2").click();
      await p.waitForSelector("#p2.active");
      assert.equal(await cmd("listen:p1").getAttribute("title"), "听第 1 段");
      assert(
        await p.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
    assert.deepEqual(errors, []);
    await p.request.post(base + "/api/logout", { headers });
    console.log(
      engine.name(),
      width,
      "pause, resume, switching and cleanup OK",
    );
  } finally {
    await browser.close();
  }
}
(async () => {
  await check(chromium, 1280);
  await check(webkit, 390);
  await check(chromium, 360);
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
