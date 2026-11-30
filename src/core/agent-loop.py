"""agent-loop.py —— 命令行主循环。

直接运行即可进入对话（注意文件名带连字符，不能被 import，只能作为脚本执行）：

    python src/core/agent-loop.py
"""

from __future__ import annotations

from agent import SimpleAgent


def run_repl(agent: SimpleAgent) -> None:
    """读取用户输入，调用 agent 对话，直到输入 exit / quit 或 EOF。"""
    print("MiniAgent 已启动，输入 exit 退出。")

    while True:
        try:
            user_input = input("你: ").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            break

        if not user_input:
            continue
        if user_input.lower() in {"exit", "quit"}:
            break

        answer = agent.chat(user_input)
        print(f"助手: {answer}")


def main() -> None:
    agent = SimpleAgent()
    run_repl(agent)


if __name__ == "__main__":
    main()
