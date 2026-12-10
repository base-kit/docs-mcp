/**
 * eval — golden query 检索质量评测
 *
 * 数据集：eval/golden.json
 *   { queries: [{ service, query, expect: [path...], type: "natural" | "title" }] }
 *
 * 指标（K = 检索条数，默认 5）：
 *   hit@1 / hit@3 / hit@5 —— 期望页面是否出现在前 1/3/5 条
 *   MRR                    —— 首个命中排名的倒数均值（未命中记 0）
 *
 * 输出：report/golden-eval.json + report/golden-eval.md
 */
import fs from 'node:fs';
import path from 'node:path';
import { log, table } from '../log.js';
import { loadService } from '../../core/runtime.js';
import { searchDocs } from '../../core/tools.js';
import { EVAL_DATASET, DATA_DIR } from '../../core/paths.js';

type QueryType = 'natural' | 'title';

interface GoldenQuery {
  service: string;
  query: string;
  expect: string[];
  type?: QueryType;
  note?: string;
}

interface GoldenDataset {
  version?: number;
  generatedAt?: string;
  queries: GoldenQuery[];
}

interface EvalOpts {
  dataset?: string;
  output?: string;
  limit?: string;
}

interface Outcome {
  service: string;
  query: string;
  type: QueryType;
  expected: string[];
  /** 0-based 首个命中排名；null = 前 K 条未命中 */
  rank: number | null;
  /** 实际返回的前 5 条 path（用于失败分析） */
  top: string[];
}

interface Metrics {
  total: number;
  hit1: number;
  hit3: number;
  hit5: number;
  mrr: number;
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function metrics(outcomes: Outcome[]): Metrics {
  const total = outcomes.length;
  if (total === 0) return { total: 0, hit1: 0, hit3: 0, hit5: 0, mrr: 0 };
  const hit = (k: number) => outcomes.filter((o) => o.rank !== null && o.rank < k).length;
  const mrr = outcomes.reduce((sum, o) => sum + (o.rank === null ? 0 : 1 / (o.rank + 1)), 0) / total;
  return { total, hit1: hit(1) / total, hit3: hit(3) / total, hit5: hit(5) / total, mrr };
}

function metricCells(m: Metrics): string[] {
  return [String(m.total), pct(m.hit1), pct(m.hit3), pct(m.hit5), m.mrr.toFixed(3)];
}

export async function evalCommand(services: string[], opts: EvalOpts): Promise<void> {
  const datasetPath = opts.dataset ? path.resolve(opts.dataset) : EVAL_DATASET;
  if (!fs.existsSync(datasetPath)) {
    log.error(`数据集不存在：${datasetPath}`);
    log.info('使用 --dataset <path> 指定，或先创建 eval/golden.json');
    process.exit(1);
  }

  let dataset: GoldenDataset;
  try {
    dataset = JSON.parse(fs.readFileSync(datasetPath, 'utf-8')) as GoldenDataset;
  } catch (e) {
    log.error(`数据集解析失败：${e instanceof Error ? e.message : e}`);
    process.exit(1);
  }
  if (!Array.isArray(dataset.queries) || dataset.queries.length === 0) {
    log.error('数据集缺少非空的 queries 数组');
    process.exit(1);
  }

  const K = Math.max(1, Math.min(20, Number.parseInt(opts.limit ?? '5', 10) || 5));
  const wanted = services.length > 0 ? new Set(services) : null;
  const byService = new Map<string, GoldenQuery[]>();
  for (const q of dataset.queries) {
    if (wanted && !wanted.has(q.service)) continue;
    if (!Array.isArray(q.expect) || q.expect.length === 0) continue;
    const list = byService.get(q.service) ?? [];
    list.push(q);
    byService.set(q.service, list);
  }
  if (byService.size === 0) {
    log.error('没有匹配的查询（检查服务名或数据集）');
    process.exit(1);
  }

  const outputDir = opts.output ? path.resolve(opts.output) : path.join(process.cwd(), 'report');
  fs.mkdirSync(outputDir, { recursive: true });

  const totalQueries = [...byService.values()].reduce((s, qs) => s + qs.length, 0);
  log.section(`eval · ${byService.size} 个服务 · ${totalQueries} 条查询 · K=${K}`);

  const all: Outcome[] = [];
  const skipped: string[] = [];
  const serviceMetrics: Array<{ service: string; metrics: Metrics }> = [];

  for (const [service, queries] of [...byService.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!fs.existsSync(path.join(DATA_DIR, service, 'index.json'))) {
      skipped.push(service);
      log.warn(`${service}: 未构建索引，跳过`);
      continue;
    }

    log.info(`▶ ${service} (${queries.length} 条)`);
    let loaded;
    try {
      loaded = await loadService(service);
    } catch (e) {
      skipped.push(service);
      log.error(`${service}: 加载失败 ${e instanceof Error ? e.message : e}`);
      continue;
    }

    const outcomes: Outcome[] = [];
    for (const q of queries) {
      const results = await searchDocs(loaded.db, q.query, undefined, K);
      const rank = results.findIndex((r) => q.expect.includes(r.path));
      outcomes.push({
        service,
        query: q.query,
        type: q.type === 'natural' ? 'natural' : 'title',
        expected: q.expect,
        rank: rank === -1 ? null : rank,
        top: results.slice(0, 5).map((r) => r.path),
      });
    }

    all.push(...outcomes);
    const m = metrics(outcomes);
    serviceMetrics.push({ service, metrics: m });
    log.success(
      `  hit@1 ${pct(m.hit1)} · hit@3 ${pct(m.hit3)} · hit@5 ${pct(m.hit5)} · MRR ${m.mrr.toFixed(3)}`,
    );
    // 释放索引引用，降低连续评测的峰值内存
    loaded = undefined;
  }

  if (all.length === 0) {
    log.error('没有可评测的查询');
    process.exit(1);
  }

  const overall = metrics(all);
  const natural = metrics(all.filter((o) => o.type === 'natural'));
  const title = metrics(all.filter((o) => o.type === 'title'));

  console.log();
  table(
    ['服务', 'n', 'hit@1', 'hit@3', 'hit@5', 'MRR'],
    serviceMetrics.map((s) => [s.service, ...metricCells(s.metrics)]),
  );
  console.log();
  table(
    ['范围', 'n', 'hit@1', 'hit@3', 'hit@5', 'MRR'],
    [
      ['全部', ...metricCells(overall)],
      ['natural', ...metricCells(natural)],
      ['title', ...metricCells(title)],
    ],
  );

  const misses = all
    .filter((o) => o.rank === null || o.rank > 2)
    .sort((a, b) => (a.rank === null ? -1 : a.rank) - (b.rank === null ? -1 : b.rank))
    .slice(0, 15);
  if (misses.length > 0) {
    log.warn(`未命中前 3 的示例（${misses.length}）：`);
    for (const o of misses) {
      log.warn(
        `  [${o.service}] "${o.query}" → 期望 ${o.expected.join(', ')}；实际 ${o.top.slice(0, 3).join(', ') || '(空)'}`,
      );
    }
  }

  const generatedAt = new Date().toISOString();
  const jsonReport = {
    generatedAt,
    dataset: datasetPath,
    k: K,
    overall,
    byType: { natural, title },
    byService: serviceMetrics,
    skipped,
    outcomes: all,
  };
  fs.writeFileSync(path.join(outputDir, 'golden-eval.json'), JSON.stringify(jsonReport, null, 2) + '\n');

  const md = renderMarkdown({
    generatedAt,
    datasetPath,
    k: K,
    overall,
    natural,
    title,
    serviceMetrics,
    misses,
    skipped,
  });
  fs.writeFileSync(path.join(outputDir, 'golden-eval.md'), md);

  log.info(`报告：${path.join(outputDir, 'golden-eval.md')} / golden-eval.json`);
}

function renderMarkdown(input: {
  generatedAt: string;
  datasetPath: string;
  k: number;
  overall: Metrics;
  natural: Metrics;
  title: Metrics;
  serviceMetrics: Array<{ service: string; metrics: Metrics }>;
  misses: Outcome[];
  skipped: string[];
}): string {
  const row = (name: string, m: Metrics) =>
    `| ${name} | ${m.total} | ${pct(m.hit1)} | ${pct(m.hit3)} | ${pct(m.hit5)} | ${m.mrr.toFixed(3)} |`;
  const esc = (s: string) => s.replace(/\|/g, '\\|');
  const missRows = input.misses
    .map(
      (o) =>
        `| \`${esc(o.service)}\` | ${esc(o.query)} | ${esc(o.expected.join(', '))} | ${
          o.rank === null ? '未命中' : `#${o.rank + 1}`
        } | ${esc(o.top.slice(0, 3).join(', ') || '(空)')} |`,
    )
    .join('\n');

  return `# Golden Query 检索质量评测

- 生成时间：${input.generatedAt}
- 数据集：\`${input.datasetPath}\`
- 指标：hit@1 / hit@3 / hit@5、MRR（首个命中排名的倒数均值，未命中记 0）
- K = ${input.k}（每次检索返回条数）

## 总览

| 范围 | 查询数 | hit@1 | hit@3 | hit@5 | MRR |
|---|---:|---:|---:|---:|---:|
${row('全部', input.overall)}
${row('natural', input.natural)}
${row('title', input.title)}

## 分服务

| 服务 | 查询数 | hit@1 | hit@3 | hit@5 | MRR |
|---|---:|---:|---:|---:|---:|
${input.serviceMetrics.map((s) => row(s.service, s.metrics)).join('\n')}

## 未命中前 3 的样例

| 服务 | 查询 | 期望路径 | 实际排名 | 实际前 3 |
|---|---|---|---|---|
${missRows || '| — | — | — | — | — |'}

${input.skipped.length ? `## 跳过\n\n${input.skipped.map((s) => `- ${s}`).join('\n')}\n` : ''}
## 说明

- \`title\` 查询由页面标题自动生成，是检索基线；\`natural\` 查询为人工标注。
- 路径为构建索引时的文档 path；上游文档改版后需同步更新 \`eval/golden.json\`。
`;
}
