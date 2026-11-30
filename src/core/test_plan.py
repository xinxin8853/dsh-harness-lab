"""test_plan.py —— 验证「模糊需求 -> JSON 采集计划 -> 模拟执行」。

运行：
    python src/core/test_plan.py
"""

from __future__ import annotations

from agent import SimpleAgent


def main() -> None:
    agent = SimpleAgent()
    question = "帮我调研一下最近的人工智能大模型发展情况"

    print(f"用户: {question}\n")
    reply = agent.chat(question)

    print("\n模型返回的原始 JSON 采集计划:")
    print(reply)


if __name__ == "__main__":
    main()
