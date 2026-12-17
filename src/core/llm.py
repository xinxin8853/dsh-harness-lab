"""llm.py —— 封装调用 DeepSeek API 的逻辑。

只负责一件事：把一组 messages 交给模型，拿回纯文本回复。
不持有会话状态，也不关心业务逻辑。

依赖：
    pip install openai

环境变量：
    DEEPSEEK_API_KEY   DeepSeek 的 API Key
"""

from __future__ import annotations

import os
from typing import Any

from openai import OpenAI

DEEPSEEK_BASE_URL = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com").rstrip("/")
DEFAULT_MODEL = os.environ.get("DEEPSEEK_MODEL", "deepseek-flash")


class LLMClient:
    """对 Chat Completions 接口的薄封装。"""

    def __init__(
        self,
        api_key: str | None = None,
        model: str = DEFAULT_MODEL,
        base_url: str = DEEPSEEK_BASE_URL,
        temperature: float = 0.7,
        max_tokens: int = 2048,
        json_mode: bool = False,
    ) -> None:
        resolved_key = api_key or os.environ.get("DEEPSEEK_API_KEY")
        if not resolved_key:
            raise ValueError(
                "缺少 API Key：请传入 api_key 参数，或设置环境变量 DEEPSEEK_API_KEY。"
            )

        self.client = OpenAI(api_key=resolved_key, base_url=base_url)
        self.model = model
        self.temperature = temperature
        self.max_tokens = max_tokens
        self.json_mode = json_mode

    def complete(self, messages: list[dict[str, Any]]) -> str:
        """发送完整的消息列表，返回模型的文本回复。

        异常（网络错误、鉴权失败等）不在这里吞掉，交由调用方处理。
        """
        return self.complete_message(messages)["content"]

    def complete_message(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        tool_choice: Any = None,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        """标准 OpenAI Function Calling（非流式）。

        返回 {"content": str, "tool_calls": list[dict]}。
        """
        extra: dict[str, Any] = {}
        if self.json_mode:
            extra["response_format"] = {"type": "json_object"}
        if tools:
            extra["tools"] = tools
        if tool_choice is not None:
            extra["tool_choice"] = tool_choice

        kwargs: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "temperature": self.temperature,
            "max_tokens": self.max_tokens,
            "stream": False,
            **extra,
        }
        if timeout is not None:
            kwargs["timeout"] = timeout

        response: Any = self.client.chat.completions.create(**kwargs)
        message = response.choices[0].message
        tool_calls: list[dict[str, Any]] = []
        for call in message.tool_calls or []:
            tool_calls.append(call.model_dump())
        return {"content": (message.content or "").strip(), "tool_calls": tool_calls}

    def __repr__(self) -> str:
        return f"LLMClient(model={self.model!r})"
