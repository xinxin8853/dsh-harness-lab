"""ui.py —— 终端界面小工具：ANSI 颜色、欢迎横幅、结果框与进度提示。

颜色默认只在交互式终端（TTY）开启，方便重定向输出和跑测试。
可通过环境变量强制开关：FORCE_COLOR=1 强制开启，NO_COLOR=1 强制关闭。
"""

from __future__ import annotations

import os
import shutil
import sys
import unicodedata

# --- ANSI 颜色码 ---------------------------------------------------------
RESET = "\033[0m"
BOLD = "\033[1m"
DIM = "\033[2m"

RED = "\033[31m"
GREEN = "\033[32m"
YELLOW = "\033[33m"
CYAN = "\033[36m"

BRIGHT_RED = "\033[91m"
BRIGHT_GREEN = "\033[92m"
BRIGHT_YELLOW = "\033[93m"
BRIGHT_MAGENTA = "\033[95m"
BRIGHT_CYAN = "\033[96m"
BRIGHT_WHITE = "\033[97m"

_MAX_BOX_WIDTH = 88


def _color_enabled() -> bool:
    if os.environ.get("NO_COLOR"):
        return False
    if os.environ.get("FORCE_COLOR"):
        return True
    return sys.stdout.isatty()


def colored(text: str, color: str = "", *, bold: bool = False) -> str:
    """按需给文本加上 ANSI 颜色；不支持颜色时原样返回。"""
    if not _color_enabled():
        return text
    prefix = (BOLD if bold else "") + color
    if not prefix:
        return text
    return f"{prefix}{text}{RESET}"


# --- 常用语义化输出 ------------------------------------------------------
def info(text: str) -> None:
    print(colored(text, CYAN))


def success(text: str) -> None:
    print(colored(text, BRIGHT_GREEN))


def warn(text: str) -> None:
    print(colored(text, BRIGHT_YELLOW))


def error(text: str) -> None:
    print(colored(text, BRIGHT_RED))


# --- 显示宽度计算（中文 / emoji 占两格） --------------------------------
def _char_width(ch: str) -> int:
    if unicodedata.category(ch) in {"Mn", "Me", "Cf"}:  # 组合符、变体选择符、零宽连接符
        return 0
    return 2 if unicodedata.east_asian_width(ch) in {"W", "F"} else 1


def text_width(text: str) -> int:
    return sum(_char_width(ch) for ch in text)


def _pad(text: str, width: int) -> str:
    return text + " " * max(0, width - text_width(text))


def _wrap(text: str, width: int) -> list[str]:
    """按显示宽度折行，避免中文 / emoji 把边框撑歪。"""
    lines: list[str] = []
    for raw in text.splitlines() or [""]:
        if not raw:
            lines.append("")
            continue
        current: list[str] = []
        current_width = 0
        for ch in raw:
            char_width = _char_width(ch)
            if current and current_width + char_width > width:
                lines.append("".join(current))
                current, current_width = [], 0
            current.append(ch)
            current_width += char_width
        lines.append("".join(current))
    return lines


def _box_width(lines: list[str], title: str | None) -> int:
    content = max((text_width(line) for line in lines), default=0)
    if title:
        content = max(content, text_width(title))
    term_width = shutil.get_terminal_size((100, 24)).columns
    max_width = max(20, min(_MAX_BOX_WIDTH, term_width - 4))
    return max(min(content, max_width), min(24, max_width))


def print_box(
    lines: list[str],
    *,
    title: str | None = None,
    color: str = BRIGHT_CYAN,
) -> None:
    """用彩色边框把多行内容框起来。"""
    inner = _box_width(lines, title)
    body: list[str] = []
    for line in lines:
        body.extend(_wrap(line, inner))
    if not body:
        body = [""]

    def border(text: str) -> str:
        return colored(text, color, bold=True)

    print(border("╭" + "─" * (inner + 2) + "╮"))
    if title:
        print(
            border("│")
            + " "
            + colored(_pad(title, inner), BRIGHT_YELLOW, bold=True)
            + " "
            + border("│")
        )
        print(border("├" + "─" * (inner + 2) + "┤"))
    for line in body:
        print(
            border("│")
            + " "
            + colored(_pad(line, inner), BRIGHT_WHITE)
            + " "
            + border("│")
        )
    print(border("╰" + "─" * (inner + 2) + "╯"))


def print_welcome() -> None:
    """启动横幅。"""
    print()
    print_box(
        [
            "🤖  MiniAgent 情报助手已启动",
            "",
            "💡  直接输入你的调研需求，我会先规划、再并发检索。",
            "🚪  输入 exit 或 quit 退出，也可以按 Ctrl+C。",
        ],
        color=BRIGHT_CYAN,
    )
    print()


def print_reply(reply: str) -> None:
    """把模型的最终回复放进亮色框里展示。"""
    text = (reply or "（模型没有返回内容）").strip()
    print_box(
        text.splitlines() or [""],
        title="🤖 MiniAgent 的回复",
        color=BRIGHT_MAGENTA,
    )
