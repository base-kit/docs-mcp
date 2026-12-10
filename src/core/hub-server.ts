/**
 * hub-server —— 单进程聚合全部已构建服务
 *
 * 与 per-service server 的区别：
 * - 只启动 1 个进程、暴露 5 个工具（4 个带 `service` 参数 + list_services），
 *   而不是 N 个进程 / 4N 个工具
 * - 索引按需懒加载（首次访问某服务时才载入），LRU 控制常驻内存
 * - 单服务 server 仍保留，兼容旧 .mcp.json；`docs-mcp config --hub` 生成聚合块
 *
 * 用法：
 *   node dist/core/hub-server.js                      # 全部已构建服务
 *   node dist/core/hub-server.js --services vue,vite  # 仅加载指定服务
 *   DOCS_MCP_HUB_CACHE=1 node ...                     # 常驻服务数上限（默认 2）
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { searchDocs, getPage, listSections, grepDocs } from './tools.js';
import { loadServiceConfig, listServices } from './config.js';
import { loadService, type LoadedService } from './runtime.js';
import {
  formatSearchResults,
  formatPage,
  pageNotFoundMessage,
  formatSections,
  formatGrepMatches,
} from './format.js';
import { DATA_DIR } from './paths.js';
import type { Manifest } from './types.js';

/** 运行期版本：从项目根 package.json 读取（dist/core/ → ../../package.json） */
const PKG_VERSION = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'package.json'), 'utf-8'),
).version as string;

/** 常驻内存的服务数上限（hybrid 索引较大，默认只保留 2 个） */
const HUB_CACHE = Math.max(1, Number.parseInt(process.env.DOCS_MCP_HUB_CACHE ?? '2', 10) || 2);

interface ServiceInfo {
  service: string;
  docsName: string;
  mode: 'fulltext' | 'hybrid';
  builtAt?: string;
  gitCommit?: string;
  sourceFiles?: number;
  indexKB: number;
}

/** 已构建索引的服务（services/*.json 且 data/<svc>/{index,pages}.json 存在） */
function builtServices(): string[] {
  return listServices().filter(
    (s) =>
      fs.existsSync(path.join(DATA_DIR, s, 'index.json')) &&
      fs.existsSync(path.join(DATA_DIR, s, 'pages.json')),
  );
}

/** 解析 --services a,b,c（只用于 hub 模式） */
function parseServiceFilter(argv: string[]): string[] | undefined {
  const i = argv.indexOf('--services');
  if (i === -1) return undefined;
  const raw = argv[i + 1];
  if (!raw) return undefined;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function describeService(service: string): ServiceInfo {
  const config = loadServiceConfig(service);
  const indexKB = Math.round(fs.statSync(path.join(DATA_DIR, service, 'index.json')).size / 1024);
  let builtAt: string | undefined;
  let gitCommit: string | undefined;
  let sourceFiles: number | undefined;
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(DATA_DIR, service, 'manifest.json'), 'utf-8'),
    ) as Manifest;
    builtAt = manifest.builtAt;
    gitCommit = manifest.gitCommit;
    sourceFiles = manifest.fileCount;
  } catch {
    // manifest 缺失/损坏：不影响服务可用性，只是少了构建信息
  }
  return {
    service,
    docsName: config.docsName,
    mode: config.mode ?? 'fulltext',
    builtAt,
    gitCommit,
    sourceFiles,
    indexKB,
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const filter = parseServiceFilter(argv);
  let names = builtServices();

  if (filter) {
    const wanted = new Set(filter);
    names = names.filter((n) => wanted.has(n));
  }

  if (names.length === 0) {
    console.error('No built services found. Run: npx docs-mcp install --build');
    process.exit(1);
  }

  const infos = names.map((n) => {
    try {
      return describeService(n);
    } catch {
      return { service: n, docsName: n, mode: 'fulltext' as const, indexKB: 0 };
    }
  });

  const serviceEnum = z.enum(names as [string, ...string[]]);

  // ── 懒加载 + LRU（只保留最近使用的 HUB_CACHE 个服务） ─────────────────────
  const cache = new Map<string, Promise<LoadedService>>();
  function getService(service: string): Promise<LoadedService> {
    const hit = cache.get(service);
    if (hit) {
      // 刷新 LRU 顺序
      cache.delete(service);
      cache.set(service, hit);
      return hit;
    }

    const pending = loadService(service);
    cache.set(service, pending);
    pending.catch(() => {
      if (cache.get(service) === pending) cache.delete(service);
    });

    while (cache.size > HUB_CACHE) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined || oldest === service) break;
      cache.delete(oldest);
      console.error(`[hub] evicted ${oldest} (cache limit ${HUB_CACHE})`);
    }
    return pending;
  }

  const server = new McpServer({
    name: 'docs-mcp-hub',
    version: PKG_VERSION,
  });

  const serviceArg = serviceEnum.describe(
    'Documentation service name (call list_services first if unsure)',
  );

  // ── list services ─────────────────────────────────────────────────────────
  server.tool(
    'list_services',
    'List available documentation services (name, docs, mode, build info). Use the returned service name as the `service` argument of the other tools.',
    {},
    async () => {
      const rows = infos
        .map(
          (i) =>
            `- \`${i.service}\` — ${i.docsName} (${i.mode})` +
            (i.gitCommit ? ` @${i.gitCommit}` : '') +
            (i.builtAt ? ` · built ${i.builtAt.slice(0, 10)}` : '') +
            (i.indexKB ? ` · ${i.indexKB} KB` : ''),
        )
        .join('\n');
      return {
        content: [
          {
            type: 'text',
            text: `Available documentation services (${infos.length}):\n\n${rows}\n\nPass one of these names as the \`service\` argument.`,
          },
        ],
      };
    },
  );

  // ── search ────────────────────────────────────────────────────────────────
  server.tool(
    'search_docs',
    'Search one documentation service by keyword. Returns matching sections with scores. Call list_services first if you are unsure which service to use.',
    {
      service: serviceArg,
      query: z.string().describe('Search query, e.g. "computed", "v-model", "proxy_pass"'),
      category: z.string().optional().describe('Filter by documentation category (optional)'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe('Maximum number of results (default: 5)'),
    },
    async ({ service, query, category, limit }) => {
      try {
        const loaded = await getService(service);
        const results = await searchDocs(loaded.db, query, category, limit ?? 5);
        return {
          content: [
            {
              type: 'text',
              text: `**Service**: \`${service}\` (${loaded.config.docsName})\n\n${formatSearchResults(results, query)}`,
            },
          ],
        };
      } catch (e) {
        return {
          content: [{ type: 'text', text: `Failed to search "${service}": ${errorMessage(e)}` }],
          isError: true,
        };
      }
    },
  );

  // ── get ───────────────────────────────────────────────────────────────────
  server.tool(
    'get_doc',
    'Get the full content of a documentation page. Provide the service name and the page path (without leading slash or .md extension).',
    {
      service: serviceArg,
      path: z.string().describe('Documentation page path, e.g. "guide/computed"'),
    },
    async ({ service, path: docPath }) => {
      try {
        const loaded = await getService(service);
        const page = getPage(loaded.pages, docPath);
        if (!page) {
          return {
            content: [{ type: 'text', text: pageNotFoundMessage(docPath, loaded.pages) }],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: `**Service**: \`${service}\` (${loaded.config.docsName})\n\n${formatPage(page)}`,
            },
          ],
        };
      } catch (e) {
        return {
          content: [{ type: 'text', text: `Failed to load "${service}": ${errorMessage(e)}` }],
          isError: true,
        };
      }
    },
  );

  // ── list sections ─────────────────────────────────────────────────────────
  server.tool(
    'list_doc_sections',
    'List the table of contents / section structure of a documentation service. Optionally filter by category.',
    {
      service: serviceArg,
      category: z.string().optional().describe('Filter by documentation category (optional)'),
    },
    async ({ service, category }) => {
      try {
        const loaded = await getService(service);
        const sections = listSections(loaded.pages, category);
        if (sections.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: `No sections found${category ? ` for category "${category}"` : ''} in "${service}".`,
              },
            ],
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: `**Service**: \`${service}\` (${loaded.config.docsName})\n\n${formatSections(sections, loaded.config.docsName)}`,
            },
          ],
        };
      } catch (e) {
        return {
          content: [{ type: 'text', text: `Failed to load "${service}": ${errorMessage(e)}` }],
          isError: true,
        };
      }
    },
  );

  // ── grep ──────────────────────────────────────────────────────────────────
  server.tool(
    'grep_docs',
    'Grep (regex) across one documentation service. Returns matching lines with page paths — use to find where an API, symbol, or option name appears.',
    {
      service: serviceArg,
      pattern: z.string().describe('Regex pattern, e.g. "proxy_pass", "storeToRefs"'),
      category: z.string().optional().describe('Filter by documentation category (optional)'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Maximum number of matches (default: 20)'),
    },
    async ({ service, pattern, category, limit }) => {
      try {
        const loaded = await getService(service);
        const { error, matches } = grepDocs(loaded.pages, pattern, category, limit ?? 20);
        if (error) {
          return { content: [{ type: 'text', text: error }], isError: true };
        }
        return {
          content: [
            {
              type: 'text',
              text: `**Service**: \`${service}\` (${loaded.config.docsName})\n\n${formatGrepMatches(matches, pattern)}`,
            },
          ],
        };
      } catch (e) {
        return {
          content: [{ type: 'text', text: `Failed to load "${service}": ${errorMessage(e)}` }],
          isError: true,
        };
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `docs-mcp hub started on stdio · ${names.length} services · lazy load (cache=${HUB_CACHE})`,
  );
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
