# Speak30

适合个人或小组自托管的英语与普通话练习室。两种语言各有 30 课，支持按段循环、自动跟读、录音回听、专项练习、脱稿自评和独立学习记录。前端为原生 HTML、CSS 和 JavaScript，服务端使用 FastAPI、SQLite 和本地挂载的课程。图标见 [Lucide 许可证](web/lucide-license.txt)。

本仓库只提供程序、部署模板与测试。使用者自行准备有权使用的独立课程包。没有课程也能启动、登录并看到导入提示。默认没有账号，不开放注册。没有讯飞配置时可以完成听读和录音，评测入口会明确显示未配置。

## 本地试运行

推荐 Python 3.12。下面的命令在项目根目录执行。

```sh
python3.12 -m venv .venv
. .venv/bin/activate
pip install -r requirements-dev.txt
python -m pytest -q
python manage.py user owner
SECURE_COOKIE=0 uvicorn server:app --host 127.0.0.1 --port 18732 --no-access-log
```

输入至少 12 个字符的口令，访问 [本机练习室](http://localhost:18732/)。再次运行 user 命令会更新同名账号口令并使其所有登录失效。Ctrl+C 停止服务。非 Docker 方式直接读取进程环境变量，不自动载入 .env。

## 导入课程

对可信来源的资源包先核对校验值，解压到私有临时目录。如下操作须在启动前执行，完整解码检查需要安装 FFmpeg 和 ffprobe。

```sh
mkdir -p ../materials
tar -xzf /path/to/courses.tar.gz -C ../materials
python import_courses.py ../materials content --require-audio
python manage.py check --require-audio --decode
```

目录含 catalog.json、courses/ 和 media/。目录清单是由 id、lang、title、topic、count、duration、voice、version 组成的对象数组，ID 从 en-01 到 en-30、zh-01 到 zh-30。每份 courses/ID.json 包含相同元数据及以下字段。

- intro 和 challenge 是听前提示、脱稿任务。普通话附 gold 金句。
- segments 是按序号排列的段落，每段含 id、text、start、end，英语另含 translation。序号从 1 开始，时间用秒，首段从 0 起，末段结束于 duration。正文为干净评测文本。
- focus 是专项列表。每项含段号 segment、原文片段 quote、提示 tip 和独立音轨标志 track。全文用 media/ID.mp3，专项用 media/ID-s1.mp3 等。改稿或换音频要重新对齐和更新 version。

导入器只复制清单所需文件，先验证再发布。重复导入相同内容会跳过。更新时换新目录，切换只读挂载后重建容器。不要把私有资源、原始讲义或录音上传到代码仓库。

## Docker 和 HTTPS

先按上文导入，或在首次空站启动前创建空的 content。Linux 下容器用户为 10001，需能读取课程并写入数据目录。若仅试运行，可用以下配置。

```sh
cp .env.example .env
chmod 600 .env
mkdir -p data content
sudo chown 10001:10001 data
docker compose -p speak30 up -d --build
docker compose -p speak30 exec app python manage.py user owner
curl -fsS http://127.0.0.1:18732/health
docker compose -p speak30 ps
```

停止使用 `docker compose -p speak30 down`。数据和课程均为主机目录。单进程部署，限流用进程内计数。线上建议每个版本放在 /opt/speak30/releases/版本号 下，在该版本的 .env 设置 TAG（镜像版本）、PORT（主机回环端口）、CONFIG（服务端私有环境文件绝对路径）、STORAGE（共享数据目录）、COURSES（当前版本的课程目录）。严禁把 CONFIG 放在公网静态目录。服务配置如下。

| 变量 | 用途 |
|---|---|
| ORIGIN | 完整外部来源，例如 https://practice.example.com ，不含路径和尾斜线 |
| SECURE_COOKIE | 公网使用 1，只有本地 HTTP 调试用 0 |
| BASE_PATH | 独立域名留空，子路径示例 /practice |
| DATA、CONTENT | 非容器方式可覆盖目录，容器内默认为 /data 和 /content |
| XFYUN_APP_ID、XFYUN_API_KEY、XFYUN_API_SECRET | 可选，使用轮换后的 [ISE 流式服务](https://www.xfyun.cn/doc/Ise/IseAPI.html) 凭据，三项齐备才开启 |
| ELEVENLABS_API_KEY | 仅供独立备课环境使用，线上留空。播放不会触发合成 |

部署新域名先替换 [HTTP 模板](deploy/http.conf) 的示例域名并启用，验证 DNS 后按对应 webroot 签发证书，接着加入 [HTTPS 模板](deploy/site.conf)。使用现有代理时只合并所需 location，保留其他站点。每次先执行 `nginx -t`，通过后平滑重载，配置自动续期与续期后的重载。容器只绑定回环口，代理必须覆盖 X-Forwarded-For，不能直通客户端传入的转发头。浏览器通过同源 HTTPS 上传，向讯飞建立 WebSocket 的是后端。

子路径部署需将 BASE_PATH 设为 /practice，在代理层剥离该前缀。保留下面 proxy_pass 的结尾斜线。建议同一来源只运行一套实例，以免共享登录 Cookie。

```nginx
location = /practice { return 308 /practice/; }
location /practice/ {
    proxy_pass http://127.0.0.1:18732/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;
    client_max_body_size 19m;
    proxy_read_timeout 235s;
    proxy_request_buffering off;
    proxy_max_temp_file_size 0;
}
```

## 数据与评测

- 浏览器需支持 AudioWorklet，麦克风需 HTTPS 或 localhost。录音转成 16 kHz 单声道 16 位 WAV，单次约 10 分钟上限。课程录音只在点击评测后发送给讯飞。超过三分钟请按段重读，页面保留本次录音供回听。分段汇总按英文词数或汉字数加权，全部段落齐备才显示。失败、拒评和课程脱稿自评不记分。
- 只在主动保存后写入账号录音，每账号最多 300 MiB。删除后旧备份在到期前仍可能保有副本。设置页导出学习事件和偏好，不导出录音和账号。导入成绩单列，不能用于达标。离线事件按账号暂存于 IndexedDB，联网后按 ID 去重。
- 备份前确认存储空间。版本目录通过 /opt/speak30/current 软链接指向，数据置于 /opt/speak30/shared/data 时可执行 [backup.sh](deploy/backup.sh)。用 SQLite 在线备份，按日调用，旧快照按脚本轮换。备份含个人数据，另行安排受保护的异机副本。
- 恢复时先在隔离目录检查备份的 PRAGMA integrity_check 为 ok，停容器，把原数据目录整体改名保留，创建新 data 目录，将备份复制为 study.sqlite3，设置目录和数据库归属为 10001，重新启动并核对。不要混用旧 WAL 与恢复的数据库。必要时重置口令使旧会话失效。
- 更新前先备份并保留旧目录、镜像和配置。新版本在新目录构建，单独导入匹配的课程，使用同一 Compose 项目名切换版本，健康检查和试听通过后再更新 current。回滚时回到旧目录执行 `docker compose -p speak30 up -d --no-build --force-recreate` 并还原链接。当前数据库为版本 1，首次启动自动建表，遇到更新的数据库版本会拒绝启动，需配套恢复兼容快照。

## 验收

后端离线测试覆盖跨账号访问、登录与退出、录音格式和删除、同步去重、拒评、超时、阈值边界与导入事务。浏览器回归会修改练习记录并删除测试账号的录音，务必使用独立的空白测试账号。将口令文件放在仓库之外。安装 Playwright 与 Chromium、WebKit 后运行以下命令。

```sh
export BASE=http://localhost:18732 TEST_USER=qa TEST_PASSWORD_FILE=/path/to/test-password
TRACKS=1 node tests/courses.cjs
node tests/browser.cjs
FULL=1 node tests/playback.cjs
```

首版离线验收通过 7 组后端测试和 60 个课程路由检查，覆盖 183 条音频的 Range 请求。浏览器使用 Chromium 1440/360 和 WebKit 390/820 像素视口，Chromium 使用模拟音源。浏览器模拟无法替代真机麦克风和已授权的真实评测联调。

## 重练和评测明细

建议重练按评测顺序标出错误或低于目标分的字词。听单词或单字会播放独立示范，听原句只播放对应的一句话。重复词从前后两个方向核对，定位不唯一时省略原句按钮。重练播放不会切换录音范围。点击已评段落旁的成绩可以查看最近五次反馈。

英语展示讯飞实际返回的准确度、标准度、流利度、完整度及逐句、逐词和音节数据。普通话展示声韵、声调、流利度、完整度、分句分数及逐字拼音和检错信息。讯飞的普通话分句可能短于正文中的一句。练习建议由本站根据薄弱项生成。旧记录保留原有字段，拒评不写入成绩。

新版私有课程包可选带有 words/ 和 sentences/ 两个目录，文件名为 16 位小写十六进制标识加 .mp3。课程的 pronunciations 按规范化词形映射到字词音频标识，普通话可以在字后加数字拼音区分读音。每段的 sentences 按原文顺序列出 text、start、end 和 track，时间为主音轨中的秒数，track 指向单句文件。standalone 为 true 时单句另行配音。仅新增练习附件时保留原有课程 version。导入命令和鉴权方式不变。没有附件时可用设备朗读，按钮会注明来源。运行 node tests/review.mjs 检查重复词、专项、分句和阈值逻辑。

## 首页脱稿评测

登录后选普通话或英语，点「开始录音」直接说，点「结束并评测」后自动转写并送评。约 3 分钟会自动结束。取消录音不会发送，录音中切到后台则停止并留在本页。首页即使没有课程也能使用。课程里的脱稿挑战继续保留自评流程。

1. 浏览器把录音发给本站的 `POST /api/transcribe`。服务端用本地 [SenseVoice 模型](https://k2-fsa.github.io/sherpa/onnx/sense-voice/pretrained.html) 转写，按安静位置切分长音频。转写不调用外部识别服务。
2. 浏览器收到转写稿后，将稿件和同一录音发给本站的 `POST /api/quick-score`。服务端使用已配置的[讯飞 ISE](https://www.xfyun.cn/doc/Ise/IseAPI.html) 按稿评测。超过 100 个英文词或汉字时使用篇章题型。两步均须登录且受限流保护，录音、文本和结果不写入学习数据库。
3. 可回听、修正转写稿和重新评测。重评会再次调用讯飞。完整度取决于录音与转写稿是否一致，无法评价观点或逻辑。重练建议由本站生成。拒评、网络失败均不记零分。刷新或离开会丢弃本页录音。

### 准备离线模型

请先核对[模型许可](https://github.com/modelscope/FunASR#license)。从上方模型文档下载 2024-07-17 的 int8 版本，将解压目录中的 `model.int8.onnx` 与 `tokens.txt` 放到程序根目录下的 `asr-model/`。模型不随代码发布。也可以用 `ASR_MODEL` 指定本地目录。Docker Compose 使用宿主机 `ASR_DIR` 只读挂载，默认 `./asr-model`，需允许容器用户 10001 读取。不要挂载含密钥或个人资料的上级目录。通过 requirements.txt 安装依赖，更新容器时重新构建镜像。转写单实例一次处理一条，超时 90 秒。Compose 默认内存上限为 1 GiB，可用 `MEM_LIMIT` 调整。

未安装转写模型时仍能录音、回听。没有讯飞配置时能单独验证转写。沿用上方测试账号和环境运行 `node tests/quick.cjs`，用模拟音源和测试响应验证界面。设置 `QUICK_AUDIO` 指向含有 `zh.wav` 和 `en.wav` 的私有测试目录可验证真实转写。使用清晰的 48 kHz 单声道示范音频，两个模式均拦截讯飞请求。
