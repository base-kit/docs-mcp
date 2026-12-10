/**
 * 工具输出格式化 —— 单服务 server 与 hub server 共用
 *
 * 保持与历史输出完全一致，避免两种模式的工具结果格式漂移。
 */
import type { DocPage, SearchResult } from './types.js';

/** 搜索结果 → markdown（空结果返回 No results found） */
export function formatSearchResults(results: SearchResult[], query: string): string {
  if (results.length === 0) {
    return `No results found for "${query}".`;
  }
  const output = results
    .map(
      (r, i) =>
        `### ${i + 1}. ${r.title}\n` +
        `- **Path**: \`${r.path}\`\n` +
        `- **Category**: ${r.category}\n` +
        `- **Section**: ${r.headings}\n` +
        `- **Score**: ${r.score.toFixed(2)}\n\n` +
        `${r.excerpt}\n`,
    )
    .join('\n---\n\n');
  return `Found ${results.length} results for "${query}":\n\n${output}`;
}

/** 完整页面 → markdown */
export function formatPage(page: DocPage): string {
  return `# ${page.title}\n\n**Path**: \`${page.path}\` | **Category**: ${page.category}\n\n${page.content}`;
}

/** 页面不存在提示（含相似路径建议） */
export function pageNotFoundMessage(docPath: string, pages: DocPage[]): string {
  const normalized = docPath.replace(/^\//, '').replace(/\.md$/, '').toLowerCase();
  const suggestions = pages
    .filter((p) => p.path.toLowerCase().includes(normalized) || p.title.toLowerCase().includes(normalized))
    .slice(0, 5)
    .map((p) => `  - \`${p.path}\` — ${p.title}`);

  const suggestionText =
    suggestions.length > 0 ? `\n\nDid you mean one of these?\n${suggestions.join('\n')}` : '';
  return `Page not found: "${docPath}"${suggestionText}`;
}

/** 目录结构 → markdown（按首段路径分组） */
export function formatSections(
  sections: Array<{ title: string; path: string }>,
  docsName: string,
): string {
  const grouped: Record<string, Array<{ title: string; path: string }>> = {};
  for (const s of sections) {
    const cat = s.path.split('/')[0];
    if (!grouped[cat]) grouped[cat] = [];
    grouped[cat].push(s);
  }

  const output = Object.entries(grouped)
    .map(([cat, items]) => {
      const header = `## ${cat}`;
      const list = items.map((item) => `  - ${item.title} → \`${item.path}\``).join('\n');
      return `${header}\n${list}`;
    })
    .join('\n\n');

  return `${docsName} Documentation Sections (${sections.length} pages):\n\n${output}`;
}

/** grep 命中 → markdown（空命中返回 No matches found） */
export function formatGrepMatches(
  matches: Array<{ path: string; line: string }>,
  pattern: string,
): string {
  if (matches.length === 0) {
    return `No matches found for /${pattern}/.`;
  }
  const grepOutput = matches.map((m, i) => `${i + 1}. \`${m.path}\`: ${m.line}`).join('\n');
  return `${matches.length} matches for /${pattern}/:\n\n${grepOutput}`;
}
