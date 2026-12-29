const { chromium } = require("playwright");
const assert = require("assert"),
  fs = require("fs");
(async () => {
  const base = process.env.BASE || "http://localhost:18732",
    b = await chromium.launch();
  try {
    const ctx = await b.newContext(),
      api = ctx.request;
    const secret = fs
      .readFileSync(process.env.TEST_PASSWORD_FILE, "utf8")
      .trim();
    const r = await api.post(base + "/api/login", {
      data: { name: process.env.TEST_USER, password: secret },
      headers: { "X-Speak": "1" },
    });
    assert.equal(r.status(), 200);
    let me = await (await api.get(base + "/api/me")).json(),
      errors = [],
      time = [],
      n = 0,
      total = 0,
      lessons = 0,
      count = 0;
    assert.equal(me.catalog.length, 60);
    const ids = [...me.catalog].sort((a, b) => a.id.localeCompare(b.id));
    async function runner(w) {
      const p = await ctx.newPage();
      await p.setViewportSize({ width: w, height: 860 });
      p.setDefaultTimeout(15000);
      p.on("pageerror", (e) => errors.push(e.message));
      p.on("response", (r) => {
        if (r.status() >= 400) errors.push([r.url(), r.status()]);
      });
      while (ids.length) {
        let item = ids.shift(),
          page = item.id.replace("-", "/"),
          start = Date.now();
        await p.goto(base + "/" + page, { waitUntil: "domcontentloaded" });
        await p.waitForSelector("#tips");
        const values = await p.evaluate(() => ({
          title: document.querySelector("h1").innerText,
          segments: document.querySelectorAll(".para").length,
          focus: document.querySelectorAll(".example h3").length,
          width: document.documentElement.scrollWidth,
          toolbar: document.querySelector(".dock").getBoundingClientRect()
            .width,
          audioRequests: performance
            .getEntriesByType("resource")
            .filter((e) => e.name.includes("/api/audio")).length,
        }));
        assert.equal(values.title, item.title);
        assert(values.segments >= 3 && values.focus >= 2);
        if (values.width > w || values.audioRequests)
          errors.push([page, w, values]);
        n += values.segments;
        total += values.focus;
        lessons++;
        time.push(Date.now() - start);
        if (process.env.TRACKS) {
          const urls = [
            "/api/audio/" + item.id,
            ...Array.from(
              { length: values.focus },
              (_, i) => "/api/focus/" + item.id + "/" + (i + 1),
            ),
          ];
          for (let path of urls) {
            const q = await api.get(base + path, {
              headers: { Range: "bytes=130-257" },
            });
            assert.equal(q.status(), 206, path);
            assert.equal((await q.body()).length, 128);
            assert.equal(q.headers()["content-type"], "audio/mpeg");
            count++;
            await q.dispose();
          }
        }
      }
    }
    await Promise.all([runner(360), runner(820), runner(1440)]);
    time.sort((a, b) => a - b);
    console.log(
      JSON.stringify({
        lessons,
        n,
        total,
        count,
        p50: time[30],
        p95: time[56],
        worst: time[59],
        errors,
      }),
    );
    assert.equal(errors.length, 0);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
