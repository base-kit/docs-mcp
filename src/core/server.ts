import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { searchDocs, getPage, listSections, grepDocs } from './tools.js';
import { toolPrefix, listServices } from './config.js';
import { loadService } from './runtime.js';
import {
  formatSearchResults,
  formatPage,
  pageNotFoundMessage,
  formatSections,
  formatGrepMatches,
} from './format.js';

/** 运行期版本：从项目根 package.json 读取（dist/core/ → ../../package.json） */
const PKG_VERSION = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', 'package.json'), 'utf-8'),
).version as string;

async function main() {
  const service = process.argv[2];
  if (!service) {
    console.error('Usage: node server.js <service>');
    console.error(`Available: ${listServices().join(', ')}`);
    process.exit(1);
  }

  const { config, db, pages, categories } = await loadService(service);
  const prefix = toolPrefix(config.name);

  const categorySchema = categories.length
    ? z.enum(categories as [string, ...string[]]).optional()
    : z.string().optional();

  const server = new McpServer({
    name: config.name,
    version: PKG_VERSION,
  });

  // ── search ────────────────────────────────────────────────────────────────
  server.tool(
    `search_${prefix}_docs`,
    `Search ${config.docsName} official documentation by keyword. Returns matching sections with scores.`,
    {
      query: z.string().describe(`Search query, e.g. "computed", "v-model", "store"`),
      category: categorySchema.describe('Filter by documentation category (optional)'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .optional()
        .describe('Maximum number of results (default: 5)'),
    },
    async ({ query, category, limit }) => {
      const results = await searchDocs(db, query, category, limit ?? 5);
      return {
        content: [{ type: 'text', text: formatSearchResults(results, query) }],
      };
    },
  );

  // ── get ───────────────────────────────────────────────────────────────────
  server.tool(
    `get_${prefix}_doc`,
    `Get the full content of a specific ${config.docsName} documentation page. Provide the path without leading slash (use list_${prefix}_doc_sections to see available paths).`,
    {
      path: z.string().describe('Documentation page path, without leading slash or .md extension'),
    },
    async ({ path: docPath }) => {
      const page = getPage(pages, docPath);

      if (!page) {
        return {
          content: [{ type: 'text', text: pageNotFoundMessage(docPath, pages) }],
          isError: true,
        };
      }

      return {
        content: [{ type: 'text', text: formatPage(page) }],
      };
    },
  );

  // ── list ──────────────────────────────────────────────────────────────────
  server.tool(
    `list_${prefix}_doc_sections`,
    `List the table of contents / section structure of ${config.docsName} documentation. Optionally filter by category.`,
    {
      category: categorySchema.describe('Filter by documentation category (optional, lists all if omitted)'),
    },
    async ({ category }) => {
      const sections = listSections(pages, category);

      if (sections.length === 0) {
        return {
          content: [{ type: 'text', text: `No sections found${category ? ` for category "${category}"` : ''}.` }],
        };
      }

      return {
        content: [{ type: 'text', text: formatSections(sections, config.docsName) }],
      };
    },
  );

  // ── grep ──────────────────────────────────────────────────────────────────
  server.tool(
    `grep_${prefix}_docs`,
    `Grep (regex) across all ${config.docsName} documentation page content. Returns matching lines with paths — use to find where an API, symbol, or option name appears across the docs (like rg).`,
    {
      pattern: z
        .string()
        .describe('Regex pattern to search across documentation content (e.g. "proxy_pass", "since: 8", "t.Object")'),
      category: categorySchema.describe('Filter by documentation category (optional)'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe('Maximum number of matches (default: 20)'),
    },
    async ({ pattern, category, limit }) => {
      const { error, matches } = grepDocs(pages, pattern, category, limit ?? 20);
      if (error) {
        return { content: [{ type: 'text', text: error }], isError: true };
      }
      return {
        content: [{ type: 'text', text: formatGrepMatches(matches, pattern) }],
      };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`${config.docsName} Docs MCP Server started on stdio`);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
