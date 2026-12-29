"""Capability-adaptive chat calls, against Azure OpenAI or plain OpenAI.

Deployments disagree about their own API: GPT-5 class models reject
`temperature` and `top_p` and rename `max_tokens` to `max_completion_tokens`,
while GPT-4o accepts all three. Rather than hard-code a model list that goes
stale, send the richer request, read the rejection, and remember what that
deployment accepts — one wasted call per deployment per process.

Mirrors web/lib/llm.ts so both halves of the system behave identically.
"""
import logging
from dataclasses import dataclass, replace

from .config import settings
from .embeddings import client

log = logging.getLogger("llm")


@dataclass(frozen=True)
class Caps:
    sampling: bool = True
    token_param: str = "max_tokens"


_caps: dict[str, Caps] = {}


def _adapt(current: Caps, err: Exception) -> Caps | None:
    """Return adjusted caps if this error is a capability complaint, else None."""
    msg = str(err).lower()

    if current.sampling and (
        "'temperature' does not support" in msg
        or "'top_p' does not support" in msg
        or ("unsupported_value" in msg and "temperature" in msg)
        or ("unsupported_value" in msg and "top_p" in msg)
    ):
        return replace(current, sampling=False)

    if current.token_param == "max_tokens" and (
        "max_completion_tokens" in msg or "'max_tokens' is not supported" in msg
    ):
        return replace(current, token_param="max_completion_tokens")

    return None


async def chat(
    messages: list[dict],
    deployment: str | None = None,
    temperature: float | None = None,
    top_p: float | None = None,
    max_tokens: int | None = None,
    response_format: dict | None = None,
    tools: list[dict] | None = None,
):
    deployment = deployment or settings.chat_model

    for _ in range(3):
        caps = _caps.get(deployment, Caps())
        kwargs: dict = {"model": deployment, "messages": messages}

        if caps.sampling:
            if temperature is not None:
                kwargs["temperature"] = temperature
            if top_p is not None:
                kwargs["top_p"] = top_p
        if max_tokens is not None:
            kwargs[caps.token_param] = max_tokens
        if response_format is not None:
            kwargs["response_format"] = response_format
        if tools:
            kwargs["tools"] = tools

        try:
            return await client().chat.completions.create(**kwargs)
        except Exception as e:
            nxt = _adapt(caps, e)
            if nxt is None:
                raise
            log.info("deployment %s: adapting params -> %s", deployment, nxt)
            _caps[deployment] = nxt

    raise RuntimeError(f"no accepted parameter set for deployment {deployment}")
