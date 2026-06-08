/**
 * 错误信息脱敏工具
 * v0.2.5 拆出（从 server.js）—— M1.7 hotfix + 单元可测
 *
 * 隐藏: Bearer token / authorization: xxx / token=xxx / apikey=xxx / api_key=xxx
 * 阈值:
 *   Bearer: 4+ 字符 (FIX #7: 8 阈值会漏掉短 token, 如某些 CI 注入的 6-7 字符测试 key)
 *   其他: 8+ 字符 (避免误伤 URL / hash 等正常日志)
 */
export function sanitizeError(text) {
  if (!text) return text;
  return String(text)
    .replace(/Bearer\s+[A-Za-z0-9._\-+=/]{4,}/g, 'Bearer ***')
    .replace(/(authorization\s*[:=]\s*)[A-Za-z0-9._\-+=/]{8,}/gi, '$1***')
    .replace(/(token|apikey|api_key)\s*[:=]\s*[A-Za-z0-9._\-+=/]{8,}/gi, '$1=***');
}
