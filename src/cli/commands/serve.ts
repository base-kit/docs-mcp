/**
 * serve — 运行 MCP stdio server（.mcp.json 注册的入口）
 *
 * 两种模式：
 * - `serve <svc>`：单服务 server（兼容旧 .mcp.json），内部 spawn dist/core/server.js
 * - `serve --all`：聚合 hub，一个进程服务全部已构建服务，懒加载索引
 *
 * 全局安装后 .mcp.json 用 `docs-mcp serve ...` 而非绝对路径，可移植、可进 git。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { SERVER_JS, HUB_SERVER_JS } from '../../core/paths.js';
import { die } from '../log.js';

interface ServeOpts {
  /** 聚合模式：单进程服务全部已构建服务 */
  all?: boolean;
  /** 聚合模式下仅加载指定服务（逗号分隔） */
  services?: string;
}

export function serveCommand(service: string | undefined, opts: ServeOpts = {}): void {
  if (opts.services && !opts.all) {
    die('--services 仅用于聚合模式：docs-mcp serve --all --services vue,vite');
  }

  if (opts.all) {
    if (!fs.existsSync(HUB_SERVER_JS)) {
      die(
        `内核未编译：${HUB_SERVER_JS}\n` +
          '全局安装请重装：npm i -g @easy-base/docs-mcp；源码安装请 pnpm build',
      );
    }
    const args = [HUB_SERVER_JS, ...(opts.services ? ['--services', opts.services] : [])];
    const child = spawn('node', args, {
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  if (!service) {
    die('用法：docs-mcp serve <service> 或 docs-mcp serve --all');
  }
  if (!fs.existsSync(SERVER_JS)) {
    die(
      `内核未编译：${SERVER_JS}\n` +
        '全局安装请重装：npm i -g @easy-base/docs-mcp；源码安装请 pnpm build',
    );
  }
  const child = spawn('node', [SERVER_JS, service], {
    stdio: 'inherit',
    env: process.env,
  });
  child.on('exit', (code) => process.exit(code ?? 0));
}
