"""Speech-to-text for voice search, via Whisper.

Whisper sits on a different API surface from chat and embeddings — a multipart
upload to `/audio/transcriptions` with its own api-version — so it gets its own
thin client rather than being bent into the chat helper.

The `prompt` parameter matters more than it looks. Whisper uses it as a
spelling hint, so feeding it the vocabulary of this app ("pgvector", "Postgres",
"embedding") is the difference between "PG vector" and "pgvector" in a search
query that then has to match indexed text exactly.
"""
import logging

import httpx

from .config import settings

log = logging.getLogger("speech")

# What Whisper accepts. Browsers record webm/opus; phones often produce m4a.
SUPPORTED_FORMATS = {
    "flac", "m4a", "mp3", "mp4", "mpeg", "mpga", "oga", "ogg", "wav", "webm",
}

MAX_AUDIO_BYTES = 25 * 1024 * 1024  # the per-request ceiling on both providers

DEFAULT_HINT = (
    "pgvector, Postgres, HNSW, embedding, chunk, retrieval, rerank, RAG, "
    "TypeScript, Python, Docker, API, endpoint, repository, function, class"
)


class SpeechError(RuntimeError):
    pass


async def transcribe(
    audio: bytes,
    filename: str = "audio.webm",
    language: str | None = None,
    hint: str | None = None,
) -> dict:
    """Returns {"text": ...}. Raises SpeechError with a message worth showing."""
    if not audio:
        raise SpeechError("no audio received")
    if len(audio) > MAX_AUDIO_BYTES:
        raise SpeechError(
            f"audio is {len(audio) / 1024 / 1024:.1f}MB; the limit is 25MB"
        )

    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext not in SUPPORTED_FORMATS:
        raise SpeechError(
            f"unsupported audio format '{ext}'. Supported: "
            + ", ".join(sorted(SUPPORTED_FORMATS))
        )

    data: dict[str, str] = {"prompt": hint or DEFAULT_HINT}
    if language:
        data["language"] = language

    # The two providers differ in how the model is addressed and how the
    # request is authenticated; everything past this point is identical.
    if settings.is_openai:
        url = f"{settings.openai_base_url.rstrip('/')}/audio/transcriptions"
        headers = {"Authorization": f"Bearer {settings.openai_api_key}"}
        data["model"] = settings.whisper_model
    else:
        url = (
            f"{settings.azure_openai_endpoint.rstrip('/')}"
            f"/openai/deployments/{settings.azure_openai_whisper_deployment_name}"
            f"/audio/transcriptions"
            f"?api-version={settings.azure_openai_whisper_api_version}"
        )
        headers = {"api-key": settings.azure_openai_api_key}

    try:
        async with httpx.AsyncClient(timeout=120.0) as client:
            resp = await client.post(
                url,
                headers=headers,
                files={"file": (filename, audio)},
                data=data,
            )
    except httpx.HTTPError as e:
        raise SpeechError(f"could not reach the speech service: {e}") from e

    if resp.status_code == 404:
        setting = (
            "OPENAI_WHISPER_MODEL" if settings.is_openai
            else "AZURE_OPENAI_WHISPER_DEPLOYMENT_NAME"
        )
        raise SpeechError(
            f"speech model '{settings.whisper_model}' does not exist on "
            f"{settings.llm_endpoint}. Enable or deploy a whisper model, "
            f"or set {setting} in .env."
        )
    if resp.status_code >= 400:
        raise SpeechError(f"speech service returned {resp.status_code}: {resp.text[:300]}")

    try:
        payload = resp.json()
    except Exception as e:
        raise SpeechError(f"unreadable response from the speech service: {e}") from e

    text = (payload.get("text") or "").strip()
    log.info("transcribed %d bytes -> %d chars", len(audio), len(text))
    return {"text": text}
