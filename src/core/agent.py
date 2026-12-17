"""agent.py —— 把模糊需求转成 JSON 采集计划的极简 Agent。

SimpleAgent 只做五件事：
1. 在 chat() 中用 System Prompt 让模型扮演「网络信息采集规划专家」；
2. 把模型返回的 JSON 解析成采集计划；
3. 并发执行采集计划（Tavily 搜索，按 URL 和标题去重）；
4. 对排名靠前的结果，调用 fetcher 深度爬取网页正文；
5. 把抓取到的真实正文作为上下文再次交给模型，生成自然语言回答。
"""

from __future__ import annotations

from typing import Any

import difflib
import json
import re
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import ui
from fetcher import fetch
from llm import DEFAULT_MODEL, DEEPSEEK_BASE_URL, LLMClient
from searcher import SearchHit, TavilySearcher
from session import Session
from sources import domain_of, is_blocked, is_listing_page, source_weight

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
- 如果检索结果不足以回答问题，请如实说明哪些信息缺失，不要编造；
- 如果你觉得现有的搜索词不够精准，需要补充搜索，请在回答的最后单独一行输出：
  [Need More Search: 新的搜索关键词]
  系统会自动为你执行第二次搜索。如果你觉得信息足够了，就不要输出这一行。
"""



TOOL_SYSTEM_PROMPT = """你是一名严谨的网络调研助手。
你可以使用以下工具：
- web_search(query, max_results)：搜索互联网，返回标题、URL 和摘要。
- web_fetch(url)：抓取指定网页的正文（支持 HTML 和 PDF）。

工作方式：
1. 回答需要外部事实、最新信息或原文核对的问题前，先调用 web_search。
2. 如果摘要不足以确认细节，调用 web_fetch 打开权威来源原文；可以多轮搜索和抓取。
3. 收集到足够信息后，不再调用工具，直接用中文给出最终答案。

要求：
- 完整覆盖题目的每个小问，给出明确的数字、日期、名单、排名和结论。
- 关键结论后标注来源 URL。
- 无法确认的信息如实说明，不要编造。
- 如果题目要求生成文件，在最终回答中用 [Save File: 文件名] 标明文件名，并紧接着输出完整内容的代码块。"""

TOOLS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "web_search",
            "description": "搜索互联网，返回标题、URL 和摘要列表",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "搜索关键词"},
                    "max_results": {"type": "integer", "description": "返回结果数量（1-20，默认 10）"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "web_fetch",
            "description": "抓取指定 URL 的网页正文（支持 HTML 和 PDF）",
            "parameters": {
                "type": "object",
                "properties": {"url": {"type": "string", "description": "要抓取的完整 URL"}},
                "required": ["url"],
            },
        },
    },
]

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
        self.system_prompt = system_prompt or TOOL_SYSTEM_PROMPT
        self.session = session or Session(system_prompt=self.system_prompt)

    def _build_messages(self, user_message: str) -> list[dict[str, str]]:
        history = [m for m in self.session.messages() if m["role"] != "system"]
        return [
            {"role": "system", "content": self.system_prompt},
            *history,
            {"role": "user", "content": user_message},
        ]

    def chat(self, user_message: str) -> str:
        """标准 Function Calling 循环：首轮只发送 system + 用户原始 prompt + tools。"""
        self.session.add("user", user_message)
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": self.system_prompt},
            {"role": "user", "content": user_message},
        ]
        max_rounds = 8
        final_text = ""
        for round_index in range(max_rounds + 1):
            is_last = round_index >= max_rounds
            response = self.llm.complete_message(
                messages,
                tools=TOOLS,
                tool_choice="none" if is_last else "auto",
                timeout=60.0,
            )
            content = response["content"]
            tool_calls = response["tool_calls"]
            if content:
                print(f"Assistant: {content[:200]}")
            if not is_last and tool_calls:
                normalized: list[dict[str, Any]] = []
                for i, call in enumerate(tool_calls):
                    call = dict(call)
                    call.setdefault("type", "function")
                    call["id"] = call.get("id") or f"call_{round_index}_{i}"
                    normalized.append(call)
                messages.append({"role": "assistant", "content": content, "tool_calls": normalized})
                for call in normalized:
                    fn = call.get("function") or {}
                    name = str(fn.get("name", ""))
                    raw_args = fn.get("arguments", "{}")
                    if isinstance(raw_args, str):
                        try:
                            args = json.loads(raw_args) if raw_args.strip() else {}
                        except Exception:
                            args = {}
                    elif isinstance(raw_args, dict):
                        args = raw_args
                    else:
                        args = {}
                    result = self._execute_tool_call(name, args)
                    messages.append({"role": "tool", "tool_call_id": call["id"], "content": result})
                continue
            final_text = content.strip()
            break
        if not final_text:
            final_text = "无法从现有信息中生成最终答案。"
        self.session.add("assistant", final_text)
        return final_text

    def _execute_tool_call(self, name: str, args: dict[str, Any]) -> str:
        if name == "web_search":
            query = str(args.get("query", "")).strip()
            if not query:
                return "web_search 缺少 query 参数"
            try:
                max_results = int(args.get("max_results", 10))
            except (TypeError, ValueError):
                max_results = 10
            max_results = min(max(max_results, 1), 20)
            print(ui.colored(f"\n[Tool Call] -> web_search: {query}", ui.YELLOW))
            try:
                if self.searcher is None:
                    self.searcher = TavilySearcher()
                hits = self.searcher.search(query, max_results=max_results)
            except Exception as exc:
                print(ui.colored(f"[Tool Result] <- web_search: ERROR ({exc})", ui.RED))
                return f"web_search 失败: {exc}"
            if not hits:
                return "没有搜索到结果。"
            lines = []
            for i, hit in enumerate(hits, 1):
                snippet = re.sub(r"\s+", " ", hit.content or "").strip()[:400]
                lines.append(f"[{i}] {hit.title or '（无标题）'}\nURL: {hit.url}\n摘要: {snippet}")
            print(ui.colored(f"[Tool Result] <- web_search: {len(hits)} results", ui.GREEN))
            return "\n\n".join(lines)[:12000]

        if name == "web_fetch":
            url = str(args.get("url", "")).strip()
            if not url:
                return "web_fetch 缺少 url 参数"
            print(ui.colored(f"\n[Tool Call] -> web_fetch: {url}", ui.YELLOW))
            res = fetch(url, timeout=15.0)
            if not res.ok:
                print(ui.colored(f"[Tool Result] <- web_fetch: ERROR ({res.error})", ui.RED))
                return f"web_fetch 失败 ({url}): {res.error or '无正文'}"
            print(ui.colored(f"[Tool Result] <- web_fetch: 200 OK ({len(res.text)} chars)", ui.GREEN))
            return f"URL: {res.url or url}\n正文:\n{res.text[:12000]}"

        return f"未知工具: {name}"

    def _process_and_answer(self, user_message: str, plan: dict, hits: list, extra_instruction: str = "") -> str:
        print(ui.colored("\n🕸️  开始深度爬取网页正文...", ui.CYAN))
        top_hits = hits[:3]
        
        def fetch_hit_content(hit):
            # 打印显式的工具调用 trace
            print(ui.colored(f"\n[Tool Call] -> web_fetch", ui.YELLOW))
            print(f"  URL: {hit.url}")
            res = fetch(hit.url, timeout=8.0)
            if res.ok:
                print(ui.colored(f"[Tool Result] <- web_fetch: 200 OK ({len(res.text)} chars)", ui.GREEN))
                return f"【{hit.title}】\n来源: {hit.url}\n正文：{res.text[:3000]}"
            print(ui.colored(f"[Tool Result] <- web_fetch: ERROR ({res.error})", ui.RED))
            return None

        fetched_contexts = []
        with ThreadPoolExecutor(max_workers=3) as pool:
            futures = {pool.submit(fetch_hit_content, hit): hit for hit in top_hits}
            for future in as_completed(futures):
                content = future.result()
                if content:
                    fetched_contexts.append(content)

        return self._answer_with_results(user_message, plan, hits, fetched_contexts, extra_instruction)

    def _answer_with_results(
        self, user_message: str, plan: dict, hits: list[SearchHit], fetched_contexts: list[str], extra_instruction: str = ""
    ) -> str:
        goal = plan.get("goal")
        parts = [f"用户的问题：{user_message}"]
        if isinstance(goal, str) and goal.strip():
            parts.append(f"调研目标：{goal.strip()}")

        if fetched_contexts:
            parts.append("以下是从部分网页中抓取到的真实正文内容：\n\n" + "\n\n".join(fetched_contexts))
            parts.append("请优先基于上述正文内容回答。")
        else:
            parts.append("未成功抓取到网页正文，以下提供搜索引擎摘要：")

        parts.append(
            f"\n以下是全部 {len(hits)} 条检索结果（请根据序号进行来源标注）：\n"
            f"{self._format_results(hits)}"
        )
        
        if extra_instruction:
            parts.append(f"\n\n【重要提示】\n{extra_instruction}")

        parts.append("\n\n请综合以上信息回答问题，并**使用 Markdown 表格或列表排版**，以便于阅读。")

        return self.llm.complete(
            [
                {"role": "system", "content": ANSWER_SYSTEM_PROMPT},
                {"role": "user", "content": "\n\n".join(parts)},
            ]
        )

    @staticmethod
    def _format_results(hits: list[SearchHit], limit: int = 30, snippet: int = 300) -> str:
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
        
        # 打印显式的 web_search 工具调用 trace
        print(ui.colored(f"\n[Tool Call] -> web_search", ui.YELLOW))
        print(f"  Queries: {queries}")
        print(f"  Max Results: {max_results}")
        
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
        
        # 打印显式的 web_search 结果 trace
        print(ui.colored(f"[Tool Result] <- web_search: {len(ordered)} results", ui.GREEN))
        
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