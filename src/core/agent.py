"""agent.py —— 把模糊需求转成 JSON 采集计划的极简 Agent。

SimpleAgent 只做五件事：
1. 在 chat() 中用 System Prompt 让模型扮演「网络信息采集规划专家」；
2. 把模型返回的 JSON 解析成采集计划；
3. 并发执行采集计划（Tavily 搜索，按 URL 和标题去重）；
4. 对排名靠前的结果，调用 fetcher 深度爬取网页正文；
5. 把抓取到的真实正文作为上下文再次交给模型，生成自然语言回答。
"""

from __future__ import annotations

import difflib
import json
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from . import ui
from .fetcher import fetch
from .llm import DEFAULT_MODEL, DEEPSEEK_BASE_URL, LLMClient
from .searcher import SearchHit, TavilySearcher
from .session import Session
from .sources import (
    domain_of,
    is_blocked,
    is_listing_page,
    is_summary_only_domain,
    source_weight,
)

_TRACKING_KEYS = {"from", "ref", "scm", "source", "spm"}
_NEAR_DUPLICATE_THRESHOLD = 0.80

SYSTEM_PROMPT = """你是一名网络信息采集规划专家。
用户会用模糊的自然语言提出调研需求，你需要把它转化为可以直接执行的 JSON 采集计划。

请先用一段话总结你的采集计划，然后再输出 JSON 格式的计划。
总结要用自然、连贯的中文说清楚：打算查什么、去哪些来源查、关注什么时间范围。
JSON 必须放在总结之后、作为回复的最后一部分，并用 ```json 代码块包裹。
不要输出除「一段总结」和「JSON 计划」之外的内容。

JSON 格式：
{
  "goal": "本次调研要回答的核心问题",
  "targets": ["要检索的目标网站或信息来源"],
  "keywords": ["检索关键词"],
  "time_range": "时间范围，例如 最近7天",
  "max_results": 10
}
"""

ANSWER_SYSTEM_PROMPT = """你是一名严谨的调研分析助手。
用户会提出一个问题，同时你会拿到一次网络检索的结果（标题、URL、摘要，以及部分网页的正文内容）。
请基于这些检索结果，用自然、连贯的中文直接回答用户的问题。

要求：
- 只输出自然语言答案，不要输出 JSON，也不要复述采集计划；
- 优先使用检索结果中的事实，关键结论后用 [序号] 标注来源；
- 如果检索结果不足以回答问题，请如实说明哪些信息缺失，不要编造。
"""


class SimpleAgent:
    """最简 Agent：理解需求 -> 生成采集计划 -> 执行采集 -> 深度阅读作答。"""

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
        json_mode: bool = False,
        searcher: TavilySearcher | None = None,
    ) -> None:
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
        """把用户输入转成采集计划并执行，再让模型基于检索结果作答。"""
        messages = self._build_messages(user_message)
        self.session.add("user", user_message)
        
        try:
            reply = self.llm.complete(messages)
        except Exception:
            self.session.pop()
            raise

        plan = self._parse_plan(reply)
        hits = self._run_plan(plan)

        if not hits:
            self.session.add("assistant", reply)
            return reply

        # ==== 深度爬取正文：摘要优先站点直接跳过，节省等待时间 ====
        # 只处理排名前 3 的结果，避免网络请求过多导致卡顿
        top_hits = hits[:3]
        summary_only_hits = [
            hit for hit in top_hits if is_summary_only_domain(domain_of(hit.url))
        ]
        crawl_hits = [
            hit for hit in top_hits if not is_summary_only_domain(domain_of(hit.url))
        ]

        for hit in summary_only_hits:
            ui.info(
                f"  ⏭️ [跳过正文抓取] {domain_of(hit.url)} - "
                "权威媒体/反爬站点，直接使用 Tavily 摘要"
            )

        fetched_contexts: list[str] = []
        if crawl_hits:
            print(ui.colored("\n🕸️  开始深度爬取网页正文...", ui.CYAN))

            def fetch_hit_content(hit: SearchHit) -> str | None:
                res = fetch(hit.url, timeout=8.0)
                if res.ok:
                    # 截取前 3000 字，避免 token 超出限制
                    return f"【{hit.title}】\n来源: {hit.url}\n正文：{res.text[:3000]}"
                return None

            try:
                with ThreadPoolExecutor(max_workers=3) as pool:
                    futures = {pool.submit(fetch_hit_content, hit): hit for hit in crawl_hits}
                    for future in as_completed(futures):
                        hit = futures[future]
                        try:
                            content = future.result()
                        except Exception as exc:
                            # 单个站点异常不能中断整体流程
                            ui.warn(
                                f"  ⚠️ [爬取失败] {domain_of(hit.url)} - "
                                f"{type(exc).__name__}: {exc}，使用搜索摘要替代"
                            )
                            continue
                        if content:
                            ui.success(
                                f"  ✅ [爬取成功] {domain_of(hit.url)} - {hit.title[:20]}..."
                            )
                            fetched_contexts.append(content)
                        else:
                            ui.warn(
                                f"  ⚠️ [爬取失败] {domain_of(hit.url)} - 使用搜索摘要替代"
                            )
            except Exception as exc:
                # 线程池创建 / 调度失败等极端情况，同样降级使用摘要
                ui.warn(
                    f"  ⚠️ [爬取异常] {type(exc).__name__}: {exc}，将使用搜索摘要作答。"
                )

        if not crawl_hits:
            ui.info("  💡 前 3 条均为摘要优先站点，已跳过全部正文抓取，直接使用 Tavily 摘要。")
        elif not fetched_contexts:
            ui.warn("  ⚠️ 正文爬取全部失败，将降级使用搜索引擎摘要作答。")
        # ==========================================================

        try:
            answer = self._answer_with_results(
                user_message,
                plan,
                hits,
                fetched_contexts,
                skipped_fetches=len(summary_only_hits),
            )
        except Exception as exc:
            self.session.add("assistant", reply)
            ui.error(f"⚠️  [回答生成失败] {type(exc).__name__}: {exc}")
            return reply

        if not answer.strip():
            self.session.add("assistant", reply)
            return reply

        self.session.add("assistant", answer)
        return answer

    def _answer_with_results(
        self,
        user_message: str,
        plan: dict,
        hits: list[SearchHit],
        fetched_contexts: list[str],
        skipped_fetches: int = 0,
    ) -> str:
        """把真实的网页正文作为上下文交给模型，生成自然语言回答（Markdown格式）。"""
        goal = plan.get("goal")
        parts = [f"用户的问题：{user_message}"]
        if isinstance(goal, str) and goal.strip():
            parts.append(f"调研目标：{goal.strip()}")

        # 1. 插入真实抓取到的网页正文；权威媒体则直接使用 Tavily 摘要
        if fetched_contexts:
            parts.append("以下是从部分网页中抓取到的真实正文内容：\n\n" + "\n\n".join(fetched_contexts))
            parts.append("请优先基于上述正文内容回答。")
            if skipped_fetches:
                parts.append(
                    f"另有 {skipped_fetches} 条权威媒体结果因反爬限制跳过了正文抓取，"
                    "请直接使用下方检索结果中的摘要。"
                )
        elif skipped_fetches:
            parts.append(
                f"{skipped_fetches} 条权威媒体结果因反爬限制跳过了正文抓取，"
                "以下直接使用搜索引擎摘要："
            )
        else:
            parts.append("未成功抓取到网页正文，以下提供搜索引擎摘要：")

        # 2. 兜底提供所有搜索结果的列表，方便模型标注来源
        parts.append(
            f"\n以下是全部 {len(hits)} 条检索结果（请根据序号进行来源标注）：\n"
            f"{self._format_results(hits)}"
        )
        
        parts.append(
            "\n\n请综合以上信息回答问题，并**使用 Markdown 表格或列表排版**，以便于阅读。"
        )

        return self.llm.complete(
            [
                {"role": "system", "content": ANSWER_SYSTEM_PROMPT},
                {"role": "user", "content": "\n\n".join(parts)},
            ]
        )

    @staticmethod
    def _format_results(hits: list[SearchHit], limit: int = 30, snippet: int = 300) -> str:
        """把检索结果格式化成带序号、可标注来源的纯文本上下文。"""
        blocks: list[str] = []
        for index, hit in enumerate(hits[:limit], 1):
            content = re.sub(r"\s+", " ", hit.content).strip()
            if len(content) > snippet:
                content = content[:snippet] + "…"
            blocks.append(
                f"[{index}] {hit.title or '（无标题）'}\n"
                f"    URL: {hit.url}\n"
                f"    摘要: {content or '（无摘要）'}"
            )
        return "\n\n".join(blocks)

    @staticmethod
    def _parse_plan(reply: str) -> dict:
        text = reply.strip()
        fence = re.search(r"```(?:json)?\s*(.*?)```", text, re.IGNORECASE | re.DOTALL)
        if fence:
            text = fence.group(1).strip()

        decoder = json.JSONDecoder()
        fallback: dict | None = None
        for match in re.finditer(r"\{", text):
            try:
                plan, _ = decoder.raw_decode(text[match.start() :])
            except json.JSONDecodeError:
                continue
            if not isinstance(plan, dict):
                continue
            if any(key in plan for key in ("goal", "targets", "keywords")):
                return plan
            if fallback is None:
                fallback = plan
        return fallback or {}

    @staticmethod
    def _clean_list(value: object) -> list[str]:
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
        try:
            number = int(value)
        except (TypeError, ValueError):
            return default
        return max(1, min(number, 50))

    @staticmethod
    def _build_query(keyword: str) -> str:
        if re.search(r"[一-鿿]", keyword):
            if any(word in keyword for word in ("最新", "新闻", "消息", "动态", "进展")):
                return keyword
            return f"{keyword} 最新消息"
        if re.search(r"\bnews\b", keyword, re.IGNORECASE):
            return keyword
        return f"{keyword} news"

    @staticmethod
    def _parse_time_range(value: object) -> str | None:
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

    def _run_plan(self, plan: dict) -> list[SearchHit]:
        if not plan:
            ui.error("⚠️  [规划失败] 模型没有返回合法的 JSON 采集计划。")
            return []

        targets = self._clean_list(plan.get("targets"))
        keywords = self._clean_list(plan.get("keywords"))
        max_results = self._clean_max_results(plan.get("max_results"))
        time_range = self._parse_time_range(plan.get("time_range"))

        print(ui.colored("═" * 56, ui.CYAN))
        print(ui.colored(f"🎯 采集目标：{plan.get('goal', '未指定')}", ui.BRIGHT_WHITE, bold=True))
        print(f"🌐 目标网站：{', '.join(targets) or '未指定'}")
        print(f"🔑 检索关键词：{', '.join(keywords) or '未指定'}")
        print(f"🕒 时间范围：{plan.get('time_range', '未指定')}")
        print(f"📦 单次条数：{max_results}")

        if not targets or not keywords:
            ui.warn("⏭️  [跳过] 目标网站或关键词为空，没有可执行的内容。")
            print(ui.colored("═" * 56, ui.CYAN))
            return []

        searcher = self.searcher
        if searcher is None:
            try:
                searcher = TavilySearcher()
            except ValueError as exc:
                ui.warn(f"⚠️  [未配置] {exc}")
                ui.info("💡 [提示] 未设置 TAVILY_API_KEY，本次只输出计划，不执行检索。")
                print(ui.colored("═" * 56, ui.CYAN))
                return []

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

        ui.warn("⏳ 规划完成，正在准备检索任务...")
        print(
            ui.colored(
                f"🔍 正在并发检索 {len(queries)} 条查询（目标网站 {len(targets)} 个）...",
                ui.BRIGHT_CYAN,
                bold=True,
            )
        )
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
                    ui.error(f"  ❌ [失败] 「{query}」{type(exc).__name__}: {exc}")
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
                ui.success(
                    f"  ✅ [完成] 「{query}」返回 {len(hits)} 条，新增 {added} 条，过滤 {blocked} 条"
                )

        def rank_key(hit: SearchHit) -> tuple[float, int]:
            trusted = source_weight(domain_of(hit.url))
            return (-(hit.score + (0.08 if trusted == 0 else 0.0)), trusted)

        ordered = sorted(unique.values(), key=rank_key)
        ordered, near_removed = self._dedupe_near_titles(ordered)
        print()
        ui.success(
            f"✅ 去重后共 {len(ordered)} 条结果（近似标题合并 {near_removed} 条）"
            "，按相关性排序、权威来源小幅加权"
            + (f"，{failures} 条查询失败" if failures else "")
        )
        for index, hit in enumerate(ordered[:20], 1):
            print(f"  {index}. [{hit.score:.2f}] {hit.title}")
            print(f"     {domain_of(hit.url)} | {self._normalize_url(hit.url)}")
        if len(ordered) > 20:
            print(f"  ... 其余 {len(ordered) - 20} 条略")
        print(ui.colored("✅ 采集计划执行完毕。", ui.BRIGHT_GREEN, bold=True))
        print(ui.colored("═" * 56, ui.CYAN))
        return ordered

    def __repr__(self) -> str:
        return f"SimpleAgent(llm={self.llm!r}, session={self.session!r})"