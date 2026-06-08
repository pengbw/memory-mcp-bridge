/**
 * L1 字符串过滤（gateway /search/memories 返回的 result.text）
 * v0.2.5 模块化重构 — 从 server.js 拆出
 *
 * gateway 返回的 result.text 格式 (formatSearchResponse):
 *   Found N matching memories:
 *
 *   - **[type]** (priority: P) [scene: X] (score: 0.123)
 *     <content>
 *
 * 按 "\n- **[" 切块, 抽每块 content 算 hash, 不在白名单则整块删。
 * fallback: 索引缺失 / 解析失败 → 返原文 (退 v0.2.3 query 污染法)。
 *
 * M4: 对每个 kept block, 在其 content 行后追加 `↳ conv=... session=... captured=...`
 *     回溯行, 让 LLM 看到记忆就能定位到原始 conv/session.
 */
import { hashContent } from './hash.js';
import { L1_DISABLE } from './config.js';
import { l1Index } from './l1-index.js';

function formatRefLine(ref) {
  if (!ref) return null;
  const shortConv = ref.conv_id.length > 24 ? ref.conv_id.slice(0, 24) + '…' : ref.conv_id;
  const shortSession = ref.session_key.length > 32 ? ref.session_key.slice(0, 32) + '…' : ref.session_key;
  return `  ↳ conv=${shortConv} session=${shortSession} captured=${ref.captured_at}`;
}

/**
 * @param {string} text - gateway /search/memories 返回的 result.text
 * @param {string} userId - agent namespace
 * @returns { text, kept, dropped, mode, refs }
 *   refs: { [content_hash]: { conv_id, session_key, captured_at } | null } — 仅 kept blocks 的 hash
 *         M4 召回时 search-memories 拿这个在每条 block 末尾附 `↳ conv=... session=...`
 *   mode: 'passthrough' | 'disabled' | 'no-whitelist' | 'empty' | 'format-unknown' | 'filtered-all' | 'filtered'
 */
export function filterSearchResultsByL1(text, userId) {
  if (!text || typeof text !== 'string') return { text, kept: 0, dropped: 0, mode: 'passthrough', refs: {} };
  if (L1_DISABLE) return { text, kept: -1, dropped: -1, mode: 'disabled', refs: {} };

  const idx = l1Index.agents[userId];
  if (!idx || !idx.allowed_hashes || idx.allowed_hashes.length === 0) {
    return { text, kept: -1, dropped: -1, mode: 'no-whitelist', refs: {} };
  }
  const allowed = new Set(idx.allowed_hashes);
  // M4: result_refs 字段向后兼容 (老 l1_index 无此字段 → 默认空对象)
  const refsMap = (idx.result_refs && typeof idx.result_refs === 'object') ? idx.result_refs : {};

  if (text.includes('No matching memories found')) {
    return { text, kept: 0, dropped: 0, mode: 'empty', refs: {} };
  }

  const headerMatch = text.match(/^Found \d+ matching memories:/);
  if (!headerMatch) {
    return { text, kept: -1, dropped: -1, mode: 'format-unknown', refs: {} };
  }
  const header = headerMatch[0];
  const body = text.substring(header.length);

  const parts = body.split(/\n(?=- \*\*\[)/);
  // FIX #2: 改用 keptItems 数组 (之前是 keptBlocks), 同时记录每个 kept block 的 hash + ref,
  //          以便后面把 ↳ 行精确插到对应 block 的 content 行后 (不是平铺在 text 末尾)。
  const keptItems = []; // [{ block, hash, ref }] 保持 display 顺序
  const refsOut = {}; // { [hash]: ref | null }
  let kept = 0, dropped = 0;
  for (const part of parts) {
    if (!part.trim()) continue;
    if (!part.trim().startsWith('- **')) continue;
    const lines = part.split('\n');
    if (lines.length < 2) {
      // 块结构异常 — 不过滤, 原样保留 (没 hash 可挂, 不附 ref)
      const ref = null;
      keptItems.push({ block: part, hash: null, ref });
      kept++;
      continue;
    }
    const contentLine = lines[1] || '';
    const content = contentLine.replace(/^ {2}/, '');
    if (!content) {
      const ref = null;
      keptItems.push({ block: part, hash: null, ref });
      kept++;
      continue;
    }
    const h = hashContent(content);
    if (allowed.has(h)) {
      const ref = refsMap[h] || null;
      keptItems.push({ block: part, hash: h, ref });
      refsOut[h] = ref;
      kept++;
    } else {
      dropped++;
    }
  }

  if (keptItems.length === 0) {
    const newText = `Found 0 matching memories in namespace=${userId} (filtered from ${kept + dropped} total).`;
    return { text: newText, kept, dropped, mode: 'filtered-all', refs: {} };
  }

  // M4: 在每条 kept block 的 content 行 (lines[1]) 后插入 `↳` 回溯行
  //     注意: 一个 block 可能有多行 (含 trailing empty line), 我们只在 content 后追加,
  //     保留后续行不变。
  const bodyWithRefs = keptItems.map(item => {
    const refLine = formatRefLine(item.ref);
    if (!refLine) return item.block;
    const lines = item.block.split('\n');
    if (lines.length < 2) return item.block;
    return [lines[0], lines[1], refLine, ...lines.slice(2)].join('\n');
  }).join('');

  const newHeader = `Found ${kept} matching memories in namespace=${userId} (filtered from ${kept + dropped} total):`;
  const newText = newHeader + '\n\n' + bodyWithRefs;
  return { text: newText, kept, dropped, mode: 'filtered', refs: refsOut };
}
