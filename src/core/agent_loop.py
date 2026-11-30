"""agent-loop.py —— 命令行主循环。

直接运行即可进入对话（注意文件名带连字符，不能被 import，只能作为脚本执行）：

    python src/core/agent-loop.py
"""

from __future__ import annotations

from . import ui
from .agent import SimpleAgent


def run_repl(agent: SimpleAgent) -> None:
    """读取用户输入，调用 agent 对话，直到输入 exit / quit 或 EOF。"""
    ui.print_welcome()

    while True:
        try:
            user_input = input(ui.colored("你: ", ui.BRIGHT_CYAN, bold=True)).strip()
        except (EOFError, KeyboardInterrupt):
            print()
            break

        if not user_input:
            continue
        if user_input.lower() in {"exit", "quit"}:
            break

        print()
        answer = agent.chat(user_input)
        print()
        print(ui.colored("助手: ", ui.BRIGHT_GREEN, bold=True))
        ui.print_reply(answer)

    print(ui.colored("👋 已退出 MiniAgent，再见！", ui.CYAN))


def main() -> None:
    agent = SimpleAgent()
    run_repl(agent)


if __name__ == "__main__":
    main()
