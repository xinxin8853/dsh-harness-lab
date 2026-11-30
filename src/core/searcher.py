"""searcher.py —— Tavily 搜索的薄封装。

只负责「查询词 -> 结构化结果」，不持有 Agent 的会话和业务逻辑。
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Any, Sequence

from tavily import TavilyClient

TimeRange = str  # "day" | "week" | "month" | "year"


@dataclass(frozen=True)
class SearchHit:
    title: str
    url: str
    content: str
    score: float = 0.0


class TavilySearcher:
    def __init__(self, api_key: str | None = None) -> None:
        key = api_key or os.environ.get("TAVILY_API_KEY")
        if not key:
            raise ValueError(
                "缺少 Tavily API Key：请设置环境变量 TAVILY_API_KEY，或传入 api_key。"
            )
        self.client = TavilyClient(api_key=key)

    def search(
        self,
        query: str,
        max_results: int = 10,
        time_range: TimeRange | None = None,
        include_domains: Sequence[str] | None = None,
    ) -> list[SearchHit]:
        params: dict[str, Any] = {"query": query, "max_results": max_results}
        if time_range is not None:
            params["topic"] = "news"
            params["time_range"] = time_range
        if include_domains:
            params["include_domains"] = list(include_domains)

        response = self.client.search(**params)
        hits: list[SearchHit] = []
        for item in response.get("results", []):
            url = item.get("url")
            if not url:
                continue
            hits.append(
                SearchHit(
                    title=item.get("title") or "",
                    url=url,
                    content=item.get("content") or "",
                    score=float(item.get("score") or 0.0),
                )
            )
        return hits
