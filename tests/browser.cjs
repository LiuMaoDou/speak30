const { chromium, webkit } = require("playwright");
const fs = require("fs"),
  assert = require("assert");
(async () => {
  const base = process.env.BASE || "http://localhost:18732";
  const secret = fs.readFileSync(process.env.TEST_PASSWORD_FILE, "utf8").trim();
  for (const [engine, w, h] of [
    [chromium, 1440, 900],
    [webkit, 390, 844],
    [webkit, 820, 1180],
    [chromium, 360, 740],
  ]) {
    const browser = await engine.launch({
      headless: true,
      args:
        engine === chromium
          ? [
              "--use-fake-ui-for-media-stream",
              "--use-fake-device-for-media-stream",
            ]
          : [],
    });
    try {
      const p = await browser.newPage({ viewport: { width: w, height: h } }),
        errors = [];
      p.setDefaultTimeout(16000);
      p.on("pageerror", (e) => errors.push(e.message));
      p.on("response", (r) => {
        if (r.status() >= 400 && r.status() !== 401)
          errors.push([r.url(), r.status()]);
      });
      const cmd = (c) => p.locator('[data-cmd="' + c + '"]').first();
      const click = (c) => cmd(c).click();
      const loaded = async (u) => {
        await p.goto(base + u);
        await p.waitForSelector("nav");
        assert(
          await p.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth,
          ),
          "overflow " + u,
        );
      };
      await p.goto(base);
      await p.fill("[name=name]", process.env.TEST_USER);
      await p.fill("[name=password]", secret);
      await p.click("button.primary");
      await p.waitForSelector(".hero");
      await loaded("/en/02");
      assert.equal(await p.locator(".para").count(), 28);
      await click("translation");
      await click("translation");
      await click("listen:p11");
      await p.waitForSelector("#p11.active");
      await p.waitForTimeout(1750);
      assert.equal(await p.locator(".active.para").count(), 0);
      await click("loop:p24");
      await p.waitForSelector("#p24.active");
      await p.selectOption("#rate", "1.25");
      await p.waitForTimeout(2700);
      assert.equal(await p.locator("#p24.active").count(), 1);
      await click("play");
      await click("star:p11");
      await click("star:p11");
      if (engine === chromium) {
        await click("record:p11");
        await p.waitForSelector("#timer");
        await p.waitForTimeout(1400);
        await click("stop");
        await p.waitForSelector("[data-cmd=mine]");
        await click("mine");
        await p.waitForTimeout(1600);
        const uploaded = p.waitForResponse((r) =>
          r.url().includes("/api/clips?"),
        );
        await click("save");
        assert.equal((await uploaded).status(), 200);
        await click("discard");
        await click("full");
        await click("record:all");
        await p.waitForSelector("#timer");
        await click("cancel");
        if (w <= 860) await click("fold");
        await click("done");
        await p.waitForSelector("dialog[open]");
        await click("close");
        await loaded("/study");
        await p
          .locator("details")
          .filter({ hasText: "录音" })
          .locator("summary")
          .click();
        p.on("dialog", (d) => d.accept());
        const deleted = p.waitForResponse(
          (r) => r.request().method() === "DELETE",
        );
        await p.locator('button[data-cmd^="delete:"]').first().click();
        assert.equal((await deleted).status(), 200);
      }
      for (const u of [
        "/settings",
        "/library?lang=zh",
        "/zh/01",
        "/study?lang=zh",
        "/",
      ])
        await loaded(u);
      console.log(w, "checks complete", JSON.stringify(errors));
      if (errors.length) process.exitCode = 1;
    } catch (e) {
      console.error("FAIL", w, String(e).slice(0, 600));
      process.exitCode = 1;
    } finally {
      await browser.close();
    }
  }
})();
