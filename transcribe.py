"""One offline SenseVoice job. PCM enters on stdin, text leaves on stdout."""

import asyncio
import os
import re
import sys
from importlib.util import find_spec
from pathlib import Path

MODEL = Path(os.getenv("ASR_MODEL", Path(__file__).with_name("asr-model")))
LOCK = asyncio.Lock()


def ready():
    return all(
        (MODEL / f).is_file() for f in ("tokens.txt", "model.int8.onnx")
    ) and all(find_spec(m) for m in ("numpy", "sherpa_onnx"))


async def run(lang, pcm):
    # Keep the model out of the web process. Stop native inference on timeout.
    async with LOCK:
        job = await asyncio.create_subprocess_exec(
            sys.executable,
            __file__,
            lang,
            str(MODEL),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env={"OPENBLAS_NUM_THREADS": "1", "PYTHONUTF8": "1"},
        )
        try:
            async with asyncio.timeout(90):
                out, _ = await job.communicate(pcm)
        finally:
            if job.returncode is None:
                job.kill()
                await job.wait()
        if job.returncode:
            raise RuntimeError("Transcription failed")
        return out.decode().strip()


def recognize(lang, root, pcm):
    import numpy as np
    import sherpa_onnx

    def create_model(itn):
        return sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=str(root / "model.int8.onnx"),
            tokens=str(root / "tokens.txt"),
            num_threads=2,
            language=lang,
            use_itn=itn,
        )

    def decode(part):
        stream = recognizer.create_stream()
        stream.accept_waveform(16000, part)
        recognizer.decode_stream(stream)
        return stream.result.text.strip()

    recognizer = create_model(True)
    numbers = []
    audio = np.frombuffer(pcm, dtype="<i2").astype("float32") / 32768
    # Choose a quiet 180 ms window between 11 and 16 seconds for each cut.
    chunks = []
    while len(audio):
        end = len(audio)
        if end > 18 * 16000:
            frames = audio[11 * 16000 : 16 * 16000].reshape(-1, 160)
            energy = np.mean(frames**2, axis=1)
            quiet = np.argmin(np.convolve(energy, np.ones(18), "valid"))
            end = 11 * 16000 + (quiet + 9) * 160
        part, audio = audio[:end], audio[end:]
        if np.max(np.abs(part)) < 0.004:
            continue
        text = decode(part)
        if text:
            if lang == "zh" and re.search("[0-9]", text):
                numbers.append((len(chunks), part))
            chunks.append(text)
    if numbers:
        # ISE expects spoken Mandarin numbers. Re-decode only these sections
        # without text normalization rather than guessing how a number was read.
        del recognizer
        recognizer = create_model(False)
        for index, part in numbers:
            spoken = decode(part)
            if spoken:
                chunks[index] = spoken.rstrip("。") + "。"
    text = (" " if lang == "en" else "").join(chunks)
    return re.sub(r"\s+", " ", text).strip()


if __name__ == "__main__":
    print(recognize(sys.argv[1], Path(sys.argv[2]), sys.stdin.buffer.read()))
