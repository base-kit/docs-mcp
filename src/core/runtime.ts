/**
 * 运行期共享加载器 —— 单服务 server 与 hub server 共用
 *
 * 负责：读 service config → 载入 Orama 索引（自动探测 hybrid/fulltext）→ 读 pages
 * → 启动时做 freshness 检查。两个入口只关心工具注册，不再各写一份加载逻辑。
 */
import fs from 'node:fs';
import path from 'node:path';
import { create, load, MODE_HYBRID_SEARCH } from '@orama/orama';
import type { AnyOrama } from '@orama/orama';
import type { DocPage, ServiceConfig } from './types.js';
import { loadServiceConfig } from './config.js';
import { checkFreshness } from './manifest.js';
import { EMBED_DIM } from './embed.js';
import { DATA_DIR } from './paths.js';

/** hybrid 索引 schema（含 embedding 字段） */
const DOC_SCHEMA = {
  id: 'string',
  title: 'string',
  path: 'string',
  category: 'string',
  pageTitle: 'string',
  headings: 'string',
  content: 'string',
  embedding: `vector[${EMBED_DIM}]`,
} as const;

/** 旧 fulltext 索引 schema（无向量字段，兼容尚未向量化的服务） */
const DOC_SCHEMA_FULLTEXT = {
  id: 'string',
  title: 'string',
  path: 'string',
  category: 'string',
  pageTitle: 'string',
  headings: 'string',
  content: 'string',
} as const;

export interface LoadedService {
  service: string;
  config: ServiceConfig;
  db: AnyOrama;
  pages: DocPage[];
  /** 从 pages 派生的合法 category（search/list 共用，消除枚举不一致） */
  categories: string[];
}

/** 加载某服务的预构建索引 + pages，并做 freshness 提示 */
export async function loadService(service: string): Promise<LoadedService> {
  const config = loadServiceConfig(service);
  const dir = path.join(DATA_DIR, service);
  const indexPath = path.join(dir, 'index.json');
  const pagesPath = path.join(dir, 'pages.json');

  if (!fs.existsSync(indexPath) || !fs.existsSync(pagesPath)) {
    throw new Error(`Index not built for "${service}". Run: npx docs-mcp build ${service}`);
  }

  const rawDB = JSON.parse(fs.readFileSync(indexPath, 'utf-8'));
  // 探测索引是否含向量（hybrid 索引）：决定 schema 与 mode，兼容旧 fulltext 索引
  // O(1) 判定：hybrid 索引的 index.vectorIndexes 含 embedding 键，fulltext 为空对象 {}
  const hasVector = Object.keys(rawDB.index?.vectorIndexes ?? {}).length > 0;
  const schema = hasVector ? DOC_SCHEMA : DOC_SCHEMA_FULLTEXT;
  const createArgs: any = hasVector ? { schema, mode: MODE_HYBRID_SEARCH } : { schema };
  const db = await create(createArgs);
  await load(db, rawDB);
  const pages: DocPage[] = JSON.parse(fs.readFileSync(pagesPath, 'utf-8'));

  // 检查文档是否已更新（签名比对，过期仅警告不中断）
  checkFreshness(service, config, dir);

  console.error(`[${service}] Loaded ${pages.length} pages`);
  const categories = [...new Set(pages.map((p) => p.category))].filter(Boolean).sort();
  return { service, config, db, pages, categories };
}
