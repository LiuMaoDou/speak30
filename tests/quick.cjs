// Uses an isolated test account. All ISE calls are intercepted, including retries.
const { chromium, webkit } = require("playwright");
const assert = require("node:assert/strict"),
  fs = require("node:fs");
const base = process.env.BASE || "http://127.0.0.1:18732";
const fixtures = process.env.QUICK_AUDIO;
const password = fs.readFileSync(process.env.TEST_PASSWORD_FILE, "utf8").trim();

async function check(engine, width, lang) {
  const en = lang === "en";
  const browser = await engine.launch({
    args:
      engine === chromium
        ? [
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            ...(fixtures
              ? [
                  "--use-file-for-fake-audio-capture=" +
                    fixtures +
                    "/" +
                    lang +
                    ".wav",
                ]
              : []),
          ]
        : [],
  });
  try {
    const page = await browser.newPage({ viewport: { width, height: 840 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.setDefaultTimeout(14000);
    const response = await page.request.post(base + "/api/login", {
      headers: { "X-Speak": "1" },
      data: { name: process.env.TEST_USER, password },
    });
    assert(response.ok());
    let transcripts = 0,
      scores = 0,
      corrected = "",
      sent = "";
    await page.route("**/api/session", async (route) => {
      const upstream = await route.fetch();
      const json = await upstream.json();
      await route.fulfill({
        json: { ...json, configured: true, transcription: true },
      });
    });
    await page.route("**/api/transcribe?*", async (route) => {
      transcripts++;
      assert.equal(
        route.request().postDataBuffer().subarray(0, 4).toString(),
        "RIFF",
      );
      if (fixtures) return route.continue();
      return route.fulfill({
        json: { text: en ? "A sunny day." : "天气晴朗。" },
      });
    });
    await page.route("**/api/quick-score", async (route) => {
      scores++;
      sent = route.request().postDataBuffer().toString("utf8");
      assert(sent.includes("RIFF"));
      if (scores === 2)
        return route.fulfill({
          status: 422,
          json: { detail: "本次未计分。请核对转写稿。" },
        });
      const word = en
        ? { text: "day", score: 71, syllables: [{ index: 1, score: 68 }] }
        : { text: "天", symbol: "tian1", issue: "声调有误" };
      return route.fulfill({
        json: {
          total: 84.99,
          fluency: 86,
          integrity: 88,
          ...(en ? { accuracy: 78 } : { tone: 78, phone: 82 }),
          words: [word],
          sentences: [{ text: word.text, total: 82 }],
        },
      });
    });
    await page.goto(base);
    await page.waitForSelector("#quick-start");
    const fit = async () =>
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    await fit();
    if (engine === webkit) return;
    await page.click('[data-lang="' + lang + '"]');
    await page.click("#quick-start");
    await page.click("#quick-cancel");
    assert.equal(transcripts, 0);
    await page.click("#quick-start");
    await page.waitForSelector("#quick-end");
    await page.waitForTimeout(fixtures ? 3900 : 750);
    await page.click("#quick-end");
    await page.waitForSelector("#quick-report strong");
    assert.equal(transcripts, 1);
    assert.equal(scores, 1);
    const draft = await page.inputValue("#quick-draft");
    assert(draft.length >= 3 && sent.includes(draft));
    assert(en ? /[a-z]/i.test(draft) : /[一-鿿]/.test(draft));
    const report = await page.innerText("#quick-report");
    for (const term of [
      "继续练习",
      "84.99",
      "完整度",
      "流利度",
      ...(en
        ? ["准确度", "标准度", "逐词反馈", "音节", "逐句评分"]
        : ["声调", "声韵", "逐字反馈", "分句评分", "声调有误"]),
    ])
      assert(report.includes(term), term);
    await fit();
    assert(
      await page.locator("#quick-clip audio").evaluate((a) => a.duration > 0),
    );
    corrected = en ? "I have a new idea." : "我有一个新想法。";
    await page.fill("#quick-draft", corrected);
    assert.equal(await page.locator("#quick-report .result").count(), 0);
    await page.click("#quick-retry");
    await page.waitForSelector(".quick-status.red");
    assert(sent.includes(corrected));
    assert(await page.isVisible("#quick-clip audio"));
    assert((await page.innerText(".quick-status")).includes("未计分"));
    await page.click("#quick-retry");
    await page.waitForSelector("#quick-report strong");
    assert.equal(scores, 3);
    assert.equal(transcripts, 1);
    await page.click("#quick-clear");
    assert.equal(await page.inputValue("#quick-draft"), "");
    assert(!(await page.isVisible("#quick-clip audio")));
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException("blocked", "NotAllowedError");
      };
    });
    await page.click("#quick-start");
    await page.waitForSelector(".quick-status.red");
    assert((await page.innerText(".quick-status")).includes("允许"));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
(async () => {
  for (const args of [
    [chromium, 1280, "en"],
    [chromium, 360, "zh"],
    [webkit, 390, "zh"],
  ]) {
    await check(...args);
    console.log(args[1], args[2], "OK");
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
