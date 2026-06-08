/**
 * 日志（写 stderr，stdout 留给 MCP 协议）
 * v0.2.5 模块化重构
 */
export function log(level, ...args) {
  process.stderr.write(`[${new Date().toISOString()}] [${level}] ${args.join(' ')}\n`);
}
