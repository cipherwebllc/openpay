// 運営が掲載を外す・戻す要求の本文の検証 (外部の監査 M-05)。route は認可の後でこれを呼ぶ
// (CSRF のフェンスが見る「通った要求は 401」に合わせ、本文の検証はセッションの後)。

import {
  AGENT_SHOP_ADMIN_BATCH_MAX,
  AGENT_SHOP_DELIST_REASONS,
  type AgentShopDelistReason,
} from '@/lib/handleStore';
import { isValidHandleFormat } from '@/lib/handle';

export const ADMIN_SHOPS_NOTE_MAX = 120;
export const ADMIN_SHOPS_BODY_MAX_BYTES = 16 * 1024;

type Invalid = { ok: false; error: 'invalid_body' | 'invalid_handles' | 'invalid_reason' | 'invalid_note' };

// handle は一覧の値をそのまま送る前提で、正規化しない (形が違えば断る)。重複は 1 つに。
function readHandles(value: unknown): { ok: true; handles: string[] } | Invalid {
  if (!Array.isArray(value) || value.length === 0 || value.length > AGENT_SHOP_ADMIN_BATCH_MAX) {
    return { ok: false, error: 'invalid_handles' };
  }
  if (!value.every((item) => typeof item === 'string' && isValidHandleFormat(item))) {
    return { ok: false, error: 'invalid_handles' };
  }
  return { ok: true, handles: [...new Set(value as string[])] };
}

// 制御文字 (改行を含む) は断る: 運営の画面の一覧に 1 行で出す記録なので (ログには本文を出さない)。
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

export function parseDelistInput(
  body: unknown,
): { ok: true; handles: string[]; reason: AgentShopDelistReason; note?: string } | Invalid {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'invalid_body' };
  const record = body as Record<string, unknown>;
  const handles = readHandles(record.handles);
  if (!handles.ok) return handles;
  if (!AGENT_SHOP_DELIST_REASONS.includes(record.reason as AgentShopDelistReason)) {
    return { ok: false, error: 'invalid_reason' };
  }
  let note: string | undefined;
  if (record.note !== undefined) {
    if (typeof record.note !== 'string') return { ok: false, error: 'invalid_note' };
    const trimmed = record.note.trim();
    if ([...trimmed].length > ADMIN_SHOPS_NOTE_MAX || CONTROL_RE.test(trimmed)) {
      return { ok: false, error: 'invalid_note' };
    }
    if (trimmed) note = trimmed;
  }
  return { ok: true, handles: handles.handles, reason: record.reason as AgentShopDelistReason, ...(note ? { note } : {}) };
}

export function parseRelistInput(body: unknown): { ok: true; handles: string[] } | Invalid {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'invalid_body' };
  return readHandles((body as Record<string, unknown>).handles);
}
