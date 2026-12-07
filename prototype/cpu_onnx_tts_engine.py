"""Local CPU synthesis for native M5, VITS, Matcha, and ZipVoice ONNX exports."""

from __future__ import annotations

import asyncio, math
from dataclasses import dataclass
from importlib.util import find_spec
from io import BytesIO
from pathlib import Path
from threading import Lock
import numpy as np, soundfile as sf
from m5_onnx_tts import create_m5_runtime, resolve_m5_assets

_MODEL_TYPES = ("m5", "zipvoice", "matcha", "vits")
_MODEL_FILES = {
    "zipvoice": {"encoder": ("encoder.int8.onnx", "encoder.onnx"), "decoder": ("decoder.int8.onnx", "decoder.onnx"), "lexicon": ("lexicon.txt",), "vocoder": ("vocos_24khz.onnx",)},
    "matcha": {"acoustic_model": ("acoustic_model.int8.onnx", "acoustic_model.onnx", "model-steps-3.onnx", "model-steps-4.onnx"), "vocoder": ("vocoder.onnx", "vocos_24khz.onnx", "vocos-22khz-univ.onnx", "hifigan_v1.onnx", "hifigan_v2.onnx", "hifigan_v3.onnx")},
    "vits": {"model": ("model.int8.onnx", "model.fp16.onnx", "model.onnx")},
}
_CONSTRUCTORS = {"zipvoice": "OfflineTtsZipvoiceModelConfig", "matcha": "OfflineTtsMatchaModelConfig", "vits": "OfflineTtsVitsModelConfig"}
_ESPEAK_FILES = ("phontab", "phonindex", "phondata", "intonations")


class CpuOnnxTtsError(RuntimeError):
    def __init__(self, code: str, detail: str):
        super().__init__(detail)
        self.code = code
    def as_dict(self) -> dict:
        return {"ok": False, "code": self.code, "detail": str(self)}

@dataclass(frozen=True)
class CpuOnnxTtsConfig:
    model_type: str
    model_dir: Path | str
    reference_audio: Path | str | None = None
    reference_text: str = ""
    num_threads: int = 4
    speaker_id: int = 0
    rule_fsts: str = ""
    lang: str = "Chinese"
    seed: int = 1234
    max_frames: int = 360
    device: str = "cpu"
    ort_gpu_dir: str = ""

def _first_file(root: Path, names: tuple[str, ...]) -> Path | None:
    return next((path for name in names if (path := root / name).is_file()), None)


def _assets(root: Path, model_type: str) -> dict[str, Path] | None:
    if model_type == "m5":
        return resolve_m5_assets(root)
    tokens = root / "tokens.txt"
    if not tokens.is_file():
        return None
    result = {"tokens": tokens}
    for role, names in _MODEL_FILES[model_type].items():
        path = _first_file(root, names)
        if path is None and role in {"encoder", "decoder"}:
            path = next((p for p in sorted(root.glob(f"{role}*.onnx")) if p.name.startswith((f"{role}.", f"{role}_")) and p.is_file()), None)
        if path is None and role == "acoustic_model":
            path = next((p for p in sorted(root.glob("model-steps-*.onnx")) if p.is_file()), None)
        if path is None and model_type == "zipvoice" and role == "vocoder":
            path = _first_file(root.parent, names)
        if path is None:
            return None
        result[role] = path
    if model_type != "zipvoice" and (lexicon := root / "lexicon.txt").is_file():
        result["lexicon"] = lexicon
    if (data_dir := root / "espeak-ng-data").is_dir():
        if not all((data_dir / name).is_file() for name in _ESPEAK_FILES):
            return None
        result["data_dir"] = data_dir
    return result


def resolve_model_assets(model_dir: Path | str, model_type: str | None = None) -> tuple[str, dict[str, Path]] | None:
    """Resolve a complete model layout without importing Sherpa or loading weights."""
    if model_type is not None and model_type not in _MODEL_TYPES:
        return None
    try:
        root = Path(model_dir).expanduser().resolve()
        if model_type is None and any(root.glob("voices*.bin")):
            return None
        for variant in ((model_type,) if model_type else _MODEL_TYPES):
            if found := _assets(root, variant):
                return variant, found
    except (OSError, RuntimeError, TypeError, ValueError):
        return None
    return None


def _validated_assets(config: CpuOnnxTtsConfig) -> dict[str, Path]:
    if config.model_type not in _MODEL_TYPES:
        raise CpuOnnxTtsError("invalid_model_type", "CPU ONNX TTS requires m5, vits, matcha or zipvoice.")
    if (type(config.num_threads) is not int or config.num_threads < 1 or type(config.speaker_id) is not int
            or config.speaker_id < 0 or not isinstance(config.rule_fsts, str) or not isinstance(config.lang, str)
            or type(config.seed) is not int or config.seed < 0 or type(config.max_frames) is not int or config.max_frames <= 6
            or config.device not in {"cpu", "cuda"} or not isinstance(config.ort_gpu_dir, str)):
        raise CpuOnnxTtsError("invalid_model_config", "Invalid CPU ONNX model configuration parameters.")
    resolved = resolve_model_assets(config.model_dir, config.model_type)
    if resolved is None:
        raise CpuOnnxTtsError("missing_model_assets", "The selected CPU ONNX model files are incomplete.")
    files = resolved[1]
    base_dir = files["tokens"].parent if "tokens" in files else Path(config.model_dir).expanduser().resolve()
    for fst in filter(None, map(str.strip, config.rule_fsts.split(","))):
        if not (base_dir / fst).is_file():
            raise CpuOnnxTtsError("missing_model_assets", "A configured TTS rule file is missing.")
    return files


def _zipvoice_reference(config: CpuOnnxTtsConfig, *, load: bool = False) -> tuple[np.ndarray, int] | None:
    if not isinstance(config.reference_text, str) or not config.reference_text.strip():
        raise CpuOnnxTtsError("missing_reference_text", "ZipVoice requires the exact transcript of the reference audio.")
    if not config.reference_audio:
        raise CpuOnnxTtsError("missing_reference_audio", "ZipVoice requires a reference WAV file.")
    try:
        raw_ref = Path(config.reference_audio).expanduser()
        path = raw_ref if raw_ref.is_absolute() else Path(config.model_dir).expanduser() / raw_ref
        if not path.is_file():
            raise CpuOnnxTtsError("missing_reference_audio", "The ZipVoice reference WAV cannot be found.")
        with sf.SoundFile(path) as audio:
            rate = audio.samplerate
            if audio.format not in {"WAV", "WAVEX"} or audio.channels not in {1, 2} or not 8000 <= rate <= 192000:
                raise CpuOnnxTtsError("invalid_reference_audio", "Use a mono or stereo reference WAV at 8–192 kHz.")
            if not 3 * rate <= audio.frames <= 6 * rate:
                raise CpuOnnxTtsError("invalid_reference_duration", "ZipVoice reference audio must be 3–6 seconds.")
            if not load:
                return None
            samples = audio.read(dtype="float32", always_2d=True).mean(axis=1)
    except CpuOnnxTtsError:
        raise
    except (OSError, ValueError, RuntimeError) as exc:
        raise CpuOnnxTtsError("invalid_reference_audio", "The ZipVoice reference WAV cannot be read.") from exc
    if not 3 * rate <= samples.size <= 6 * rate or not np.isfinite(samples).all() or not np.any(samples):
        raise CpuOnnxTtsError("invalid_reference_audio", "The ZipVoice reference WAV contains no usable speech samples.")
    return samples, rate


def cpu_onnx_readiness(config: CpuOnnxTtsConfig) -> dict:
    """Check configuration and reference metadata without loading weights."""
    status = {"model_type": config.model_type, "vram_mib": 0}
    try:
        if config.model_type == "zipvoice":
            _zipvoice_reference(config)
        _validated_assets(config)
        required_mods = ("onnxruntime", "tokenizers") if config.model_type == "m5" else ("sherpa_onnx",)
        if any(find_spec(mod) is None for mod in required_mods):
            code = "m5_onnx_unavailable" if config.model_type == "m5" else "sherpa_onnx_unavailable"
            raise CpuOnnxTtsError(code, f"The local {config.model_type} ONNX runtime is unavailable.")
    except CpuOnnxTtsError as exc:
        return {**status, **exc.as_dict()}
    return {**status, "ok": True}


class CpuOnnxAdmission:
    def __init__(self):
        self._lock, self._native_job = asyncio.Lock(), None
    async def run(self, submit, disconnected):
        async def run_native():
            if disconnected is not None and disconnected():
                raise ConnectionAbortedError()
            return await submit()
        await self._lock.acquire()
        self._native_job = job = asyncio.create_task(run_native())
        job.add_done_callback(self._finish)
        return await asyncio.shield(job)
    def _finish(self, job):
        self._native_job = None
        self._lock.release()
        if not job.cancelled():
            job.exception()

class CpuOnnxTtsEngine:
    def __init__(self, config: CpuOnnxTtsConfig):
        self.config, self._lock, self._tts = config, Lock(), None

    def _load(self, sherpa, assets: dict[str, Path]):
        variant = self.config.model_type
        model = getattr(sherpa, _CONSTRUCTORS[variant])(**{field: str(path) for field, path in assets.items()})
        rule_fsts = ",".join(str(assets["tokens"].parent / p.strip()) for p in self.config.rule_fsts.split(",") if p.strip())
        native_config = sherpa.OfflineTtsConfig(
            model=sherpa.OfflineTtsModelConfig(**{variant: model}, num_threads=self.config.num_threads, provider="cpu"),
            rule_fsts=rule_fsts,
        )
        if not native_config.validate():
            raise CpuOnnxTtsError("invalid_model_config", "Sherpa-ONNX rejected the model configuration.")
        return sherpa.OfflineTts(native_config)

    def release(self) -> None:
        with self._lock:
            tts, self._tts = self._tts, None
        if tts is not None and hasattr(tts, "close"):
            tts.close()

    def prewarm(self) -> bool:
        if self.config.model_type != "m5":
            return False
        rt = self._m5_runtime(_validated_assets(self.config))
        return bool(rt.prewarm()) if hasattr(rt, "prewarm") else False

    def unload_if_idle(self, max_idle_s: float) -> bool:
        rt = self._tts
        return bool(rt is not None and hasattr(rt, "unload_if_idle") and rt.unload_if_idle(max_idle_s))

    def _m5_runtime(self, assets: dict[str, Path]):
        try:
            with self._lock:
                self._tts = self._tts or create_m5_runtime(assets, self.config)
                return self._tts
        except (ImportError, OSError) as exc:
            raise CpuOnnxTtsError("m5_onnx_unavailable", "The local M5 ONNX runtime is unavailable.") from exc

    def synthesize_stream_pcm16(self, text: str, *, speed: float = 1.0, emotion: str | None = None, cancel_event=None):
        if self.config.model_type != "m5" or not isinstance(text, str) or not text.strip():
            raise CpuOnnxTtsError("invalid_synthesis_input", "Streaming PCM16 requires non-empty M5 text.")
        rt = self._m5_runtime(_validated_assets(self.config))
        with self._lock:
            yield from rt.synthesize_stream_pcm16(text.strip(), speed=float(speed), emotion=emotion, cancel_event=cancel_event)

    def _run_sherpa(self, text: str, assets: dict[str, Path], speed: float, reference):
        try:
            import sherpa_onnx as sherpa
        except (ImportError, OSError) as exc:
            raise CpuOnnxTtsError("sherpa_onnx_unavailable", "The local Sherpa-ONNX runtime is unavailable.") from exc
        gen = sherpa.GenerationConfig()
        gen.sid, gen.speed = self.config.speaker_id, float(speed)
        if reference is not None:
            gen.reference_audio, gen.reference_sample_rate = reference
            gen.reference_text, gen.num_steps, gen.extra = self.config.reference_text.strip(), 4, {"min_char_in_sentence": "30"}
        with self._lock:
            self._tts = self._tts or self._load(sherpa, assets)
            audio = self._tts.generate(text, gen)
        return np.asarray(audio.samples, dtype=np.float32), audio.sample_rate

    def synthesize(self, text: str, *, speed: float = 1.0, emotion: str | None = None, cancel_event=None) -> bytes:
        if not isinstance(text, str) or not text.strip() or type(speed) not in {int, float} or not math.isfinite(speed) or speed <= 0:
            raise CpuOnnxTtsError("invalid_synthesis_input", "Speech text must be non-empty and speed finite/positive.")
        reference = _zipvoice_reference(self.config, load=True) if self.config.model_type == "zipvoice" else None
        assets = _validated_assets(self.config)
        try:
            if self.config.model_type == "m5":
                rt = self._m5_runtime(assets)
                with self._lock:
                    samples, sample_rate = rt.synthesize_pcm(text.strip(), speed=float(speed), emotion=emotion, cancel_event=cancel_event)
            else:
                samples, sample_rate = self._run_sherpa(text.strip(), assets, speed, reference)
        except (CpuOnnxTtsError, ConnectionAbortedError):
            raise
        except (AttributeError, KeyError, RuntimeError, TypeError, ValueError) as exc:
            raise CpuOnnxTtsError("synthesis_failed", "CPU ONNX could not synthesize the requested text.") from exc
        if samples.ndim != 1 or not samples.size or not np.isfinite(samples).all() or sample_rate <= 0:
            raise CpuOnnxTtsError("invalid_synthesis_audio", "CPU ONNX returned no valid WAV samples.")
        stream = BytesIO()
        sf.write(stream, samples, sample_rate, format="WAV", subtype="PCM_16")
        return stream.getvalue()
