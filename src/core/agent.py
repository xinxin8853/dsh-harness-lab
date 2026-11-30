"""agent.py —— 把模糊需求转成 JSON 采集计划的极简 Agent。

SimpleAgent 只做三件事：
1. 在 chat() 中用 System Prompt 让模型扮演「网络信息采集规划专家」；
2. 把模型返回的 JSON 解析成采集计划；
3. 并发执行采集计划（Tavily 搜索，按 URL 和标题去重）。
"""

from __future__ import annotations

import difflib
import json
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from llm import DEFAULT_MODEL, DEEPSEEK_BASE_URL, LLMClient
from searcher import SearchHit, TavilySearcher
from session import Session
from sources import domain_of, is_blocked, is_listing_page, source_weight

_TRACKING_KEYS = {"from", "ref", "scm", "source", "spm"}
_NEAR_DUPLICATE_THRESHOLD = 0.80

SYSTEM_PROMPT = """你是一名网络信息采集规划专家。
用户会用模糊的自然语言提出调研需求，你需要把它转化为可以直接执行的 JSON 采集计划。
只输出 JSON，不要输出解释、前后缀或 Markdown 代码块。

JSON 格式：
{
  "goal": "本次调研要回答的核心问题",
  "targets": ["要检索的目标网站或信息来源"],
  "keywords": ["检索关键词"],
  "time_range": "时间范围，例如 最近7天",
  "max_results": 10
}
"""


class SimpleAgent:
    """最简 Agent：理解需求 -> 生成采集计划 -> 执行采集。"""

    def __init__(
        self,
        llm: LLMClient | None = None,
        session: Session | None = None,
        system_prompt: str | None = None,
        api_key: str | None = None,
        model: str = DEFAULT_MODEL,
        base_url: str = DEEPSEEK_BASE_URL,
        temperature: float = 0.3,
        max_tokens: int = 4096,
        json_mode: bool = True,
        searcher: TavilySearcher | None = None,
    ) -> None:
        # 允许注入现成的 llm / searcher（便于测试）；否则按参数自行创建。
        if llm is None:
            llm = LLMClient(
                api_key=api_key,
                model=model,
                base_url=base_url,
                temperature=temperature,
                max_tokens=max_tokens,
                json_mode=json_mode,
            )
        self.llm = llm
        self.searcher = searcher
        self.system_prompt = system_prompt or SYSTEM_PROMPT
        self.session = session or Session(system_prompt=self.system_prompt)

    def _build_messages(self, user_message: str) -> list[dict[str, str]]:
        """System Prompt + 历史记录 + 当前用户消息。"""
        history = [m for m in self.session.messages() if m["role"] != "system"]
        return [
            {"role": "system", "content": self.system_prompt},
            *history,
            {"role": "user", "content": user_message},
        ]

    def chat(self, user_message: str) -> str:
        """把用户输入转成采集计划，并模拟执行，返回模型原始回复。"""
        messages = self._build_messages(user_message)

        # 先记录用户消息；请求失败时回滚，保持历史干净。
        self.session.add("user", user_message)
        try:
            reply = self.llm.complete(messages)
        except Exception:
            self.session.pop()  # 回滚刚写入的用户消息
            raise

        self.session.add("assistant", reply)

        plan = self._parse_plan(reply)
        self._run_plan(plan)
        return reply

    @staticmethod
    def _parse_plan(reply: str) -> dict:
        """从回复中提取 JSON；模型不听话时返回空计划，不让程序崩溃。"""
        text = reply.strip()
        if text.startswith("```"):
            text = text.split("\n", 1)[-1]  # 去掉开头的 ```json
            text = text.rsplit("```", 1)[0]  # 去掉结尾的 ```

        start, end = text.find("{"), text.rfind("}")
        if start == -1 or end == -1:
            return {}
        try:
            return json.loads(text[start : end + 1])
        except json.JSONDecodeError:
            return {}

    @staticmethod
    def _clean_list(value: object) -> list[str]:
        """把模型给的列表规整成去重后的字符串列表，保持原顺序。"""
        if not isinstance(value, list):
            return []
        seen: set[str] = set()
        result: list[str] = []
        for item in value:
            if not isinstance(item, str):
                continue
            text = item.strip()
            key = text.casefold()
            if text and key not in seen:
                seen.add(key)
                result.append(text)
        return result

    @staticmethod
    def _clean_max_results(value: object, default: int = 10) -> int:
        """限制单次抓取条数，避免模型给出离谱数字。"""
        try:
            number = int(value)  # type: ignore[arg-type]
        except (TypeError, ValueError):
            return default
        return max(1, min(number, 50))

    @staticmethod
    def _build_query(keyword: str) -> str:
        """给关键词补新闻意图词，否则搜索引擎会返回实体百科页。"""
        if re.search(r"[一-鿿]", keyword):
            if any(word in keyword for word in ("最新", "新闻", "消息", "动态", "进展")):
                return keyword
            return f"{keyword} 最新消息"
        if re.search(r"\bnews\b", keyword, re.IGNORECASE):
            return keyword
        return f"{keyword} news"

    @staticmethod
    def _parse_time_range(value: object) -> str | None:
        """把「最近7天」这类自然语言映射成 Tavily 的 time_range 枚举。"""
        if not isinstance(value, str):
            return None
        match = re.search(r"(\d+)\s*[天日]", value)
        if match:
            days = int(match.group(1))
            if days <= 1:
                return "day"
            if days <= 7:
                return "week"
            if days <= 31:
                return "month"
            return "year"
        lowered = value.lower()
        if "week" in lowered or "周" in value:
            return "week"
        if "month" in lowered or "月" in value:
            return "month"
        if "year" in lowered or "年" in value:
            return "year"
        if "day" in lowered or "今天" in value:
            return "day"
        return None

    @staticmethod
    def _normalize_url(url: str) -> str:
        parts = urlsplit(url)
        host = parts.netloc.lower()
        if host.startswith("www."):
            host = host[4:]
        query = [
            (key, value)
            for key, value in parse_qsl(parts.query, keep_blank_values=True)
            if not key.lower().startswith("utm_") and key.lower() not in _TRACKING_KEYS
        ]
        return urlunsplit((parts.scheme.lower(), host, parts.path.rstrip("/"), urlencode(query), ""))

    @staticmethod
    def _title_key(title: str) -> str:
        return re.sub(r"\s+", " ", title).strip().casefold()

    @staticmethod
    def _dedupe_near_titles(
        hits: list[SearchHit], threshold: float = _NEAR_DUPLICATE_THRESHOLD
    ) -> tuple[list[SearchHit], int]:
        """合并同一事件的不同站点转载；hits 需已按质量排序，保留排名靠前者。"""
        kept: list[SearchHit] = []
        kept_titles: list[str] = []
        removed = 0
        for hit in hits:
            normalized = re.sub(r"[\W_]+", "", hit.title).casefold()
            if len(normalized) >= 10 and any(
                difflib.SequenceMatcher(None, normalized, other).ratio() >= threshold
                for other in kept_titles
            ):
                removed += 1
                continue
            kept.append(hit)
            if normalized:
                kept_titles.append(normalized)
        return kept, removed

    def _run_plan(self, plan: dict) -> None:
        """执行采集计划：并发搜索 -> 去重 -> 打印结果。"""
        if not plan:
            print("[规划失败] 模型没有返回合法的 JSON 采集计划。")
            return

        targets = self._clean_list(plan.get("targets"))
        keywords = self._clean_list(plan.get("keywords"))
        max_results = self._clean_max_results(plan.get("max_results"))
        time_range = self._parse_time_range(plan.get("time_range"))

        print("=" * 50)
        print(f"[采集目标] {plan.get('goal', '未指定')}")
        print(f"[目标网站] {', '.join(targets) or '未指定'}")
        print(f"[检索关键词] {', '.join(keywords) or '未指定'}")
        print(f"[时间范围] {plan.get('time_range', '未指定')}")
        print(f"[单次条数] {max_results}")

        if not targets or not keywords:
            print("[跳过] 目标网站或关键词为空，没有可执行的内容。")
            print("=" * 50)
            return

        searcher = self.searcher
        if searcher is None:
            try:
                searcher = TavilySearcher()
            except ValueError as exc:
                print(f"[未配置] {exc}")
                print("[提示] 未设置 TAVILY_API_KEY，本次只输出计划，不执行检索。")
                print("=" * 50)
                return

        queries: list[str] = []
        seen_queries: set[str] = set()
        for keyword in keywords:
            query = self._build_query(keyword)
            key = query.casefold()
            if key not in seen_queries:
                seen_queries.add(key)
                queries.append(query)

        unique: dict[str, SearchHit] = {}
        seen_titles: set[str] = set()
        failures = 0

        print(f"正在并发检索 {len(queries)} 条查询（目标网站 {len(targets)} 个）...")
        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = {
                pool.submit(searcher.search, query, max_results, time_range): query
                for query in queries
            }
            for future in as_completed(futures):
                query = futures[future]
                try:
                    hits = future.result()
                except Exception as exc:
                    failures += 1
                    print(f"  [失败] 「{query}」{type(exc).__name__}: {exc}")
                    continue

                added = 0
                blocked = 0
                for hit in hits:
                    if is_blocked(domain_of(hit.url)) or is_listing_page(hit.url):
                        blocked += 1
                        continue
                    url_key = self._normalize_url(hit.url)
                    title_key = self._title_key(hit.title)
                    if url_key in unique or (title_key and title_key in seen_titles):
                        continue
                    unique[url_key] = hit
                    if title_key:
                        seen_titles.add(title_key)
                    added += 1
                print(f"  [完成] 「{query}」返回 {len(hits)} 条，新增 {added} 条，过滤 {blocked} 条")

        def rank_key(hit: SearchHit) -> tuple[float, int]:
            trusted = source_weight(domain_of(hit.url))
            return (-(hit.score + (0.08 if trusted == 0 else 0.0)), trusted)

        ordered = sorted(unique.values(), key=rank_key)
        ordered, near_removed = self._dedupe_near_titles(ordered)
        print(
            f"\n去重后共 {len(ordered)} 条结果（近似标题合并 {near_removed} 条）"
            "，按相关性排序、权威来源小幅加权"
            + (f"，{failures} 条查询失败" if failures else "")
        )
        for index, hit in enumerate(ordered[:20], 1):
            print(f"  {index}. [{hit.score:.2f}] {hit.title}")
            print(f"     {domain_of(hit.url)} | {self._normalize_url(hit.url)}")
        if len(ordered) > 20:
            print(f"  ... 其余 {len(ordered) - 20} 条略")
        print("采集计划执行完毕。")
        print("=" * 50)

    def __repr__(self) -> str:
        return f"SimpleAgent(llm={self.llm!r}, session={self.session!r})"
