const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const fs = require("node:fs");
(async () => {
  const base = process.env.BASE || "http://localhost:18732",
    b = await chromium.launch();
  try {
    const ctx = await b.newContext({ permissions: [] }),
      p = await ctx.newPage(),
      api = ctx.request;
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    const login = await api.post(base + "/api/login", {
      data: {
        name: process.env.TEST_USER,
        password: fs
          .readFileSync(process.env.TEST_PASSWORD_FILE, "utf8")
          .trim(),
      },
      headers: { "X-Speak": "1" },
    });
    assert.equal(login.status(), 200);
    const cmd = (c) => p.locator('[data-cmd="' + c + '"]').first();
    const click = (c) => cmd(c).click();
    await p.goto(base + "/en/02");
    await p.waitForSelector("#tips");
    await p.selectOption("#rate", "1");
    await click("record:p1");
    await p.waitForSelector("#notice.show");
    assert.match(await p.locator("#notice").innerText(), /麦克风|设备/);
    await p.evaluate(() => {
      window.phrases = [];
      const read = () => {
        let id = document.querySelector(".para.active")?.id;
        if (id && id !== window.phrases.at(-1)) window.phrases.push(id);
      };
      new MutationObserver(read).observe(document.querySelector("#reading"), {
        attributes: true,
        subtree: true,
        attributeFilter: ["class"],
      });
    });
    if (process.env.FULL) {
      await click("play");
      await p.waitForSelector("#p1.active");
      await p.waitForSelector("#p28.active", { timeout: 125000 });
      await p.waitForSelector("#p28.active", {
        state: "detached",
        timeout: 12000,
      });
      assert.deepEqual(
        await p.evaluate(() => window.phrases),
        Array.from({ length: 28 }, (_, i) => "p" + (i + 1)),
      );
      assert.equal(await p.inputValue("#seek"), "0");
      console.log("28 contiguous paragraph highlights and replay position OK");
    }
    await click("repeat");
    await click("play");
    await p.waitForSelector("#p1.active");
    assert.match(await cmd("repeat").getAttribute("class"), /on/);
    await click("repeat");
    await click("play");
    const t = await p.inputValue("#seek");
    await p.waitForTimeout(400);
    assert.equal(await p.inputValue("#seek"), t);
    await click("play");
    for (const [sec, i, speed] of [
      [50.2, 16, "1.5"],
      [81.8, 25, "0.75"],
      [83.65, 26, "0.9"],
      [85.25, 27, "1.25"],
    ]) {
      await p.selectOption("#rate", speed);
      await p.locator("#seek").evaluate((el, t) => {
        el.value = t;
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }, sec);
      await p.waitForSelector("#p" + i + ".active", { timeout: 5000 });
    }
    await click("listen:s1");
    await p.waitForFunction(() =>
      document.querySelector("#at").textContent.includes("专项"),
    );
    await click("loop:p11");
    await p.waitForSelector("#p11.active");
    await click("shadow");
    await p.waitForFunction(() =>
      document.querySelector("#at").textContent.includes("轮到你"),
    );
    await p.waitForSelector("#p12.active");
    await click("shadow");
    await p.goto(base + "/zh/01");
    await p.waitForSelector("#tips");
    await click("listen:p1");
    await p.waitForSelector("#p1.active");
    await click("play");
    await click("self");
    await p.fill("#note", "练习语速");
    await click("note");
    await p.waitForTimeout(800);
    await p.goto(base + "/study?lang=zh");
    await p.waitForSelector("details");
    assert.match(await p.locator("#content").textContent(), /练习语速/);
    assert.deepEqual(errors, []);
    console.log(
      "microphone permission fallback, loop, pause/resume, speed, seek, focus, shadow, Mandarin and reflection OK",
    );
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
