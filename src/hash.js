/**
 * Content hash 工具
 * v0.2.5 模块化重构 — 从 server.js 拆出
 *
 * 归一化: trim + collapse 空白 + 去除首尾标点差异。
 * formatSearchResponse 拼时给 content 加了 2 空格缩进（`  ${item.content}`），
 * 从字符串还原时需 strip。
 */
import { createHash } from 'node:crypto';

export function normalizeContent(s) {
  return (s || '').replace(/\s+/g, ' ').trim();
}

export function hashContent(s) {
  return createHash('sha256').update(normalizeContent(s)).digest('hex');
}
