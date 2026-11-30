"""session.py —— 会话历史。

Session 只负责按顺序保存消息，不涉及任何网络调用。

每条消息形如 {"role": "user" | "assistant" | "system", "content": "..."}
"""

from __future__ import annotations


class Session:
    """一次会话，内部用一个列表按顺序保存所有消息。"""

    def __init__(self, system_prompt: str | None = None) -> None:
        self.history: list[dict[str, str]] = []
        if system_prompt:
            self.add("system", system_prompt)

    def add(self, role: str, content: str) -> None:
        """向历史中追加一条消息。"""
        self.history.append({"role": role, "content": content})

    def pop(self) -> dict[str, str]:
        """移除并返回最后一条消息（用于请求失败时回滚）。"""
        if not self.history:
            raise IndexError("会话历史为空，无法 pop。")
        return self.history.pop()

    def messages(self) -> list[dict[str, str]]:
        """返回可直接传给 Chat Completions API 的消息列表（副本，避免外部误改）。"""
        return [dict(msg) for msg in self.history]

    def clear(self) -> None:
        """清空对话历史（保留 system 提示词，如果存在的话）。"""
        self.history = [msg for msg in self.history if msg["role"] == "system"]

    def __len__(self) -> int:
        return len(self.history)

    def __repr__(self) -> str:
        return f"Session(messages={len(self.history)})"
