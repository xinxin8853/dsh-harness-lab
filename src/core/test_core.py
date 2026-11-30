"""test_core.py —— 重构后的临时冒烟测试（验证完毕后可删除）。

覆盖：
  1. Session 基础行为（无网络）
  2. SimpleAgent 的组合逻辑与失败回滚（用假 LLM，无网络）
  3. 真实 DeepSeek 调用
  4. agent-loop.py 以子进程方式跑通 REPL
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

from agent import SimpleAgent
from llm import LLMClient
from searcher import SearchHit
from session import Session

HERE = Path(__file__).resolve().parent


class FakeLLM:
    """替身：不联网，直接返回固定文本。"""

    def complete(self, messages: list[dict[str, str]]) -> str:
        self.last_messages = messages
        return "fake reply"


class FailingLLM:
    def complete(self, messages: list[dict[str, str]]) -> str:
        raise RuntimeError("boom")


class FakeSearcher:
    """替身：不联网，每个查询返回一条可预期的结果。"""

    def search(
        self,
        query: str,
        max_results: int = 10,
        time_range: str | None = None,
        include_domains=None,
    ) -> list[SearchHit]:
        return [SearchHit(title=f"{query} 示例", url=f"https://example.com/{query}", content="")]


def check(name: str, cond: bool, detail: str = "") -> None:
    mark = "PASS" if cond else "FAIL"
    print(f"[{mark}] {name}" + (f" — {detail}" if detail else ""))
    if not cond:
        raise AssertionError(name)


def test_session() -> None:
    s = Session(system_prompt="sys")
    check("初始含 system 消息", len(s) == 1 and s.history[0]["role"] == "system")

    s.add("user", "hi")
    s.add("assistant", "hello")
    check("add 后共 3 条", len(s) == 3)

    copy = s.messages()
    copy[1]["content"] = "changed"
    check("messages() 返回副本", s.history[1]["content"] == "hi")

    s.clear()
    check("clear 保留 system", len(s) == 1 and s.history[0]["role"] == "system")

    popped = s.pop()
    check("pop 返回并移除最后一条", popped["role"] == "system" and len(s) == 0)


def test_agent_with_fake_llm() -> None:
    fake = FakeLLM()
    agent = SimpleAgent(llm=fake, system_prompt="sys")

    reply = agent.chat("你好")
    check("chat 返回模型文本", reply == "fake reply")
    check("历史按 system->user->assistant 累积", len(agent.session) == 3)
    check(
        "请求消息含 system + 当前 user",
        [m["role"] for m in fake.last_messages] == ["system", "user"],
    )

    failing = SimpleAgent(llm=FailingLLM(), system_prompt="sys")
    try:
        failing.chat("会失败")
    except RuntimeError:
        pass
    check("请求失败时回滚用户消息", len(failing.session) == 1)


def test_real_llm() -> None:
    agent = SimpleAgent(searcher=FakeSearcher())
    print("用户: 帮我规划最近7天的AI新闻采集")
    reply = agent.chat("帮我规划最近7天的AI新闻采集")
    print(f"助手: {reply}")
    check("真实 API 返回非空回复", bool(reply), f"{len(agent.session)} 条历史")


def test_agent_loop_subprocess() -> None:
    """agent-loop.py 文件名带连字符，只能作为脚本执行，这里用子进程验证。"""
    proc = subprocess.run(
        [sys.executable, "agent-loop.py"],
        cwd=HERE,
        input="你好，我是 mini core\nexit\n",
        capture_output=True,
        text=True,
        timeout=120,
    )
    out = proc.stdout
    print("--- agent-loop.py 输出 ---")
    print(out.strip())
    print("-------------------------")
    check("子进程正常退出", proc.returncode == 0, proc.stderr.strip()[:200])
    check("REPL 显示输入提示符", "你: " in out)
    # 管道输入不会回显用户输入，只校验助手回复有内容。
    reply_text = out.split("助手: ", 1)[-1].strip()
    check("REPL 打印助手回复", bool(reply_text) and reply_text != "你:", repr(reply_text[:40]))


def main() -> None:
    test_session()
    test_agent_with_fake_llm()
    test_real_llm()
    test_agent_loop_subprocess()
    print("\n全部测试通过。")


if __name__ == "__main__":
    main()
