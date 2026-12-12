// @handle の KV 永続化 (server 専用)。lib/handle.ts の純関数を使い、handle 予約/更新/解放/
// 解決/所有一覧を提供する。名前の確保と wallet 上限は単一 EVAL で atomic に判定する。
//
// KV キー:
//   handle:{handle}            → serialized HandleRecord
//   wallet:handles:{owner}     → Redis list (所有 handle・上限管理 + "mine" 一覧)
//   shops:agent-index          → Shops API 掲載 handle の一意 list (最大 500)
//   shops:summary:{handle}     → 検索用 materialized JSON
//   shops:agent-delisted       → hash: handle → 運営が掲載を外したときの持ち主 (小文字)。保存しても枠に戻さない印
//   shops:agent-delisted:meta  → hash: handle → 外した記録の JSON (いつ・誰が・理由・メモ)。運営の一覧だけが読む
//   shops:agent-delisted:summary:{handle} → 外したときの検索用 summary の写し (取り消しで、そのまま戻す)
//
// 所有 index は Redis list で持ち、claim/release Lua 内の LPUSH/LREM で handle record と一緒に
// 更新する。読み取りエラーは [] と区別して null を返し、呼出側が中断する。

import {
  kvGet,
  kvLrange,
  kvEval,
  isKvConfigured,
} from '@/lib/kv';
import {
  parseHandleRecord,
  serializeHandleRecord,
  MAX_HANDLES_PER_WALLET,
  isReserved,
  type ClearableHandleTipField,
  type HandleRecord,
  type HandleTipConfig,
  type HandleProfile,
} from '@/lib/handle';
import type { StorefrontParts } from '@/lib/mobileOrder';
import { shopLiveKey } from '@/lib/shopLive';

// 2 つの key は画像の一覧・削除の「使っている所」(lib/images/usage.ts) も読む (同じ key をここだけで決める)。
export const handleKey = (handle: string) => `handle:${handle}`;
export const ownerIndexKey = (owner: string) => `wallet:handles:${owner.toLowerCase()}`;
export const AGENT_SHOP_INDEX_KEY = 'shops:agent-index';
export const AGENT_SHOP_INDEX_MAX = 500;
export const agentShopSummaryKey = (handle: string) => `shops:summary:${handle}`;
// 運営が掲載を外した印 (外部の監査 M-05)。印は record に足さず別の hash に持つ: record の byte 列を変えないことで、
// 印の無いお店の保存が今と同じであることを保つ (plans/m05-shop-delist.md §3)。
export const AGENT_SHOP_DELISTED_KEY = 'shops:agent-delisted';
export const AGENT_SHOP_DELISTED_META_KEY = 'shops:agent-delisted:meta';
// 外したときの検索用 summary の写し。取り消すときに、外す前とまったく同じ状態に戻すために使う (summary を作り直さない:
// 作り直すと、店主の保存の道 (検査で整えた record から作る) と違う summary ができうるため)。
export const agentShopDelistedSummaryKey = (handle: string) => `shops:agent-delisted:summary:${handle}`;
// 運営が 1 回の要求で外す・戻す件数の上限。外す Lua は record を 1 件ずつ decode する (record は最大 256 KiB)。
// 攻撃者が大きい record で枠を埋めても、1 本の EVAL の decode を 25 × 256 KiB = 6.4 MB までに抑え、片づける操作が
// 重さで落ちて使えなくなるのを断つ。500 件は画面が 25 件ずつ 20 回に分けて送る。
export const AGENT_SHOP_ADMIN_BATCH_MAX = 25;

function sameOwner(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

// Shops API 掲載 index + 検索 summary の同期処理。handle record の保存と同じ Lua に前置して、
// opt-in/opt-out・profile-only 更新・同時更新で別スナップショットが混ざらないようにする。
// 価格は decimal string のまま比較し、18 decimals を Number 化して丸めない。
// 戻り: 1=掲載同期済み/未掲載 cleanup 済み、2=index 満杯で掲載だけ拒否 (record 保存は成功)、
// 3=運営が外した掲載 (印の持ち主が今の持ち主と同じ・record 保存は成功・枠にも summary にも触れない)。
// 掲載をやめる保存 (cleanup) では、運営が外したときの summary の写しも消す: プライバシーポリシー 3-2 の「掲載の解除時には
// summary を削除し、保持しない」を、外されている間に店主が掲載をやめた場合にも守る (写しは取り消しでしか使わない)。
// summary と同じ 1 つの DEL に入れて、掲載しないお店の取得・保存のコマンド数を今と同じにする。
// 3 のとき枠と summary を消さないのは、印を付ける DELIST_AGENT_SHOPS が同じ EVAL の中で枠と summary を消すので、
// 「印が持ち主に合う handle は枠に居ない」が常に成り立つため。掲載しないお店の保存は印を読まない (コマンドを増やさない)。
const AGENT_LISTING_LUA =
  "local function decparts(v) local d=string.find(v,'.',1,true); " +
  "local i=d and string.sub(v,1,d-1) or v; local f=d and string.sub(v,d+1) or ''; " +
  "i=string.gsub(i,'^0+',''); if i=='' then i='0' end; f=string.gsub(f,'0+$',''); return i,f end; " +
  'local function declt(a,b) local ai,af=decparts(a); local bi,bf=decparts(b); ' +
  'if string.len(ai)~=string.len(bi) then return string.len(ai)<string.len(bi) end; ' +
  'if ai~=bi then return ai<bi end; local n=math.max(string.len(af),string.len(bf)); ' +
  "af=af..string.rep('0',n-string.len(af)); bf=bf..string.rep('0',n-string.len(bf)); return af<bf end; " +
  'local function syncagent(r,h,cleanup) local idx=\'' + AGENT_SHOP_INDEX_KEY + "'; " +
  "local sk='shops:summary:'..h; local sf=r.storefront; " +
  "if type(sf)~='table' or sf.agentListing~=true then if cleanup then redis.call( 'LREM',idx,0,h); redis.call( 'DEL',sk,'shops:agent-delisted:summary:'..h) end; " +
  'return 1 end; ' +
  "local dv=redis.call( 'HGET','" + AGENT_SHOP_DELISTED_KEY + "',h); if dv and dv==string.lower(r.owner) then return 3 end; " +
  "local members=redis.call( 'LRANGE',idx,0,-1); local found=false; " +
  'for _,v in ipairs(members) do if v==h then found=true; break end end; ' +
  'if not found and #members>=' + AGENT_SHOP_INDEX_MAX + " then redis.call( 'DEL',sk); return 2 end; " +
  "redis.call( 'LREM',idx,0,h); redis.call( 'LPUSH',idx,h); " +
  "local name=sf.shopName; if type(name)~='string' or name=='' then name=r.config and r.config.name end; " +
  "if type(name)~='string' or name=='' then name='@'..h end; " +
  'local itemids={}; for i=1,#sf.menu do itemids[i]=sf.menu[i].id end; ' +
  'local minp=sf.menu[1].price; local maxp=minp; for i=2,#sf.menu do local p=sf.menu[i].price; ' +
  'if declt(p,minp) then minp=p end; if declt(maxp,p) then maxp=p end end; ' +
  'local s={handle=h,name=name,mode=sf.mode,dineIn=sf.dineIn==true,acceptingOrders=sf.acceptingOrders~=false,chain=sf.chain,' +
  'menu={itemCount=#sf.menu,minPrice=minp,maxPrice=maxp,itemIds=itemids},' +
  'chains=sf.chains or {sf.chain},updatedAt=r.updatedAt}; ' +
  'if sf.tagline then s.tagline=sf.tagline end; if sf.address then s.address=sf.address end; ' +
  'if sf.openFrom then s.openFrom=sf.openFrom end; if sf.lastOrder then s.lastOrder=sf.lastOrder end; ' +
  'if sf.minLeadMinutes then s.minLeadMinutes=sf.minLeadMinutes end; ' +
  "redis.call( 'SET',sk,cjson.encode(s)); return 1 end; ";

// 所有者と読込時 updatedAt が一致するときだけ record を置換する compare-and-set (更新)。
// 戻り: 1=更新 / 2=更新したが掲載 index 満杯 / 3=更新したが運営が外した掲載 / 0=owner 不一致 / -1=消失 /
// -2=malformed / -3=updatedAt 競合。
const CAS_UPDATE =
  AGENT_LISTING_LUA +
  "local c=redis.call('GET',KEYS[1]); if not c then return -1 end; " +
  'local ok,o=pcall(cjson.decode,c); if not ok then return -2 end; ' +
  "if string.lower(o.owner)~=string.lower(ARGV[1]) then return 0 end; " +
  "if type(o.updatedAt)~='number' or o.updatedAt~=tonumber(ARGV[2]) then return -3 end; " +
  "local cleanup=type(o.storefront)=='table' and o.storefront.agentListing==true; " +
  'local nok,n=pcall(cjson.decode,ARGV[3]); if not nok then return -2 end; ' +
  "redis.call('SET',KEYS[1],ARGV[3]); return syncagent(n,string.sub(KEYS[1],8),cleanup)";

// 新規 claim の存在確認・所有数上限・保存・index 追記・旧 live 状態の失効を単一 EVAL にする。
// 戻り: 1=作成 / 2=作成したが掲載 index 満杯 / 3=作成したが運営が外した掲載 (同じ持ち主が手放して取り直した) /
// 0=既存 handle / -2=所有数上限。
const CLAIM_HANDLE =
  AGENT_LISTING_LUA +
  "if redis.call('GET',KEYS[1]) then return 0 end; " +
  "if redis.call('LLEN',KEYS[2])>=tonumber(ARGV[3]) then return -2 end; " +
  'local ok,n=pcall(cjson.decode,ARGV[1]); if not ok then return -3 end; ' +
  "redis.call('SET',KEYS[1],ARGV[1]); " +
  "redis.call('LPUSH',KEYS[2],ARGV[2]); " +
  "redis.call('DEL',KEYS[3]); return syncagent(n,ARGV[2],true)";

// 所有者一致時のみ handle・所有 index・live 状態・Shops API 掲載 (運営が外したときの summary の写しを含む) をまとめて削除する
// compare-and-delete。写しを消すのは、手放したお店の summary を保持しないため (プライバシーポリシー 3-2)。印は残す (同じ持ち主が
// 取り直しても運営が外した掲載のまま)。
// 同 owner の同時 DELETE + 別 owner の取り直しが交錯しても、新 owner のレコードを消さない。
// 戻り: 1=削除 / 0=owner 不一致 / -1=消失 / -2=malformed。
const RELEASE_HANDLE =
  "local c=redis.call('GET',KEYS[1]); if not c then return -1 end; " +
  'local ok,o=pcall(cjson.decode,c); if not ok then return -2 end; ' +
  "if type(o)~='table' or type(o.owner)~='string' then return -2 end; " +
  "if string.lower(o.owner)~=string.lower(ARGV[1]) then return 0 end; " +
  "redis.call('DEL',KEYS[1]); redis.call('LREM',KEYS[2],0,ARGV[2]); " +
  "redis.call('DEL',KEYS[3]); redis.call('LREM','" + AGENT_SHOP_INDEX_KEY + "',0,ARGV[2]); " +
  "redis.call('DEL','shops:summary:'..ARGV[2],'shops:agent-delisted:summary:'..ARGV[2]); return 1";

// handle 解決の結果。KV エラー (ok:false) を「未存在」(ok:true, record:null) と区別する。
// outage 中に @handle ページが 404 / availability が「空き」と誤答するのを防ぐため。
export type ResolveHandleResult =
  | { ok: true; record: HandleRecord | null }
  | { ok: false };

/** handle → 保存レコード。未存在/malformed は {ok:true, record:null}。KV 未設定/エラーは {ok:false}
 *  (「未設定」を「未存在」と誤魔化さない — outage 中に 404/空きと誤答するのを防ぐ)。 */
export async function resolveHandle(
  handle: string,
): Promise<ResolveHandleResult> {
  const res = await kvGet(handleKey(handle)); // 未設定なら call() が {ok:false,'unconfigured'}
  if (!res.ok) return { ok: false };
  return { ok: true, record: parseHandleRecord(res.value) };
}

/**
 * owner が保有する handle 名一覧。**KV エラーは null** を返し「空」と区別する
 * (呼出側は null で中断し、上限の bypass / index 破壊を防ぐ)。空リストは [] (ok)。
 */
export async function listHandlesForOwner(
  owner: string,
): Promise<string[] | null> {
  if (!isKvConfigured()) return null;
  const res = await kvLrange(ownerIndexKey(owner), 0, -1);
  if (!res.ok) return null;
  const list = (res.value ?? []).filter(
    (x): x is string => typeof x === 'string',
  );
  return Array.from(new Set(list)); // 防御的 dedup (通常フローでは重複しない)
}

export interface OwnedHandle {
  handle: string;
  record: HandleRecord;
}

/**
 * owner が保有する handle を **保存レコード込み**で返す (編集 UI の prefill 用)。
 * 名前一覧 → 各 handle の record 取得 (最大 MAX_HANDLES_PER_WALLET=3 件なので N+1 許容)。
 * **KV エラーは null** を返し「空」と区別する (listHandlesForOwner と同じ流儀)。index に
 * 名前はあるが record が消えている/壊れている entry は黙ってスキップ (self-heal は別 op)。
 */
export async function listHandleRecordsForOwner(
  owner: string,
): Promise<OwnedHandle[] | null> {
  const names = await listHandlesForOwner(owner);
  if (names === null) return null;
  // 各 handle の record 取得は独立なので並列化 (上限 3 件・直列 N+1 を 1 ラウンドに潰す)。
  const results = await Promise.all(names.map((h) => kvGet(handleKey(h))));
  const out: OwnedHandle[] = [];
  for (let i = 0; i < names.length; i++) {
    const res = results[i];
    if (!res.ok) return null; // 取得失敗は「空」と誤認しない
    const record = parseHandleRecord(res.value);
    // owner を再確認: 過去の stale index が別 wallet の record を指しても他人の handle を
    // 編集対象として返さない。
    if (record && sameOwner(record.owner, owner)) out.push({ handle: names[i], record });
  }
  return out;
}

export type ReserveStatus =
  | 'created'
  | 'updated'
  | 'reserved'
  | 'conflict'
  | 'taken'
  | 'limit'
  | 'kv_unavailable'
  | 'kv_error';

export type ReserveResult =
  | {
      status: 'created' | 'updated';
      record: HandleRecord;
      listing?: 'index_full' | 'delisted';
    }
  | {
      status: Exclude<ReserveStatus, 'created' | 'updated'>;
      record?: never;
    };

/**
 * handle を予約 (新規) または更新 (所有者のみ)。
 * - 既存 & 別 owner → 'taken' / 既存 & 同 owner + updatedAt 一致 → 設定更新。
 * - 既存 & 同 owner でも expectedUpdatedAt 欠落/不一致 → 'conflict'。
 * - 記録が読めないのに expectedUpdatedAt あり → 作り直さない: キーが無い (読み込んだ後に削除された) なら 'conflict'・
 *   壊れた記録なら 'taken' (claim に進まない)。
 * - 新規 → EVAL で存在確認・所有数上限・保存・index 追記・旧 live 状態失効を atomic に行う。
 */
export async function reserveOrUpdateHandle(input: {
  handle: string;
  owner: string;
  config: HandleTipConfig;
  // explicit null のみを route が抽出する。省略は保持・検証済みの値は上書き。
  clear?: ReadonlySet<ClearableHandleTipField>;
  profile?: HandleProfile;
  // storefront の三状態: undefined = 変更しない / null = 削除 / object = 置換。
  // (StorefrontParts は menu≥1 ゆえ「空オブジェクトでクリア」が表現できないため null を使う。)
  storefront?: StorefrontParts | null;
  // 既存更新の読込 baseline。新規 claim では不要 (claim Lua が名前の一意性を守る)。
  expectedUpdatedAt?: number;
  nowMs: number;
}): Promise<ReserveResult> {
  if (!isKvConfigured()) return { status: 'kv_unavailable' };
  const {
    handle,
    owner,
    config,
    clear,
    profile,
    storefront,
    expectedUpdatedAt,
    nowMs,
  } = input;
  const key = handleKey(handle);
  // profile の三状態: undefined = 「変更しない」(update は既存を保持・新規は無し)、
  // object = 置換 (空 {} は明示クリア)。config だけ更新する client が link-in-bio を
  // 不意に消さないため (omit と explicit-empty を区別)。
  const profileProvided = profile !== undefined;
  const cleanedProfile =
    profileProvided && Object.keys(profile).length > 0 ? profile : undefined;
  const storefrontProvided = storefront !== undefined;

  const existingRes = await kvGet(key);
  if (!existingRes.ok) return { status: 'kv_error' };
  const existing = parseHandleRecord(existingRes.value);

  if (existing) {
    if (!sameOwner(existing.owner, owner)) return { status: 'taken' };
    // 古い client の expectedUpdatedAt 欠落も安全側で拒否する。初回 GET と CAS の二段で
    // stale write を止め、config.to を含む全置換 payload の巻き戻りを防ぐ。
    if (expectedUpdatedAt !== existing.updatedAt) return { status: 'conflict' };
    // 高度 tip メタは省略時に保持し、明示 null だけを削除する。他の config は従来の置換。
    const mergedConfig: HandleTipConfig = {
      ...config,
      message: clear?.has('message') ? undefined : config.message ?? existing.config.message,
      thanks: clear?.has('thanks') ? undefined : config.thanks ?? existing.config.thanks,
      thanksUrl: clear?.has('thanksUrl') ? undefined : config.thanksUrl ?? existing.config.thanksUrl,
      // 旧 webhook (退役) は existing の読み出しで既に捨てているので、この置換で KV からも消える。
    };
    // omit (undefined) なら既存 profile を保持、provided なら置換 (空はクリア)。
    const nextProfile = profileProvided ? cleanedProfile : existing.profile;
    // storefront も同様: undefined=保持 / null=クリア / object=置換。
    const nextStorefront = storefrontProvided ? (storefront ?? undefined) : existing.storefront;
    const record: HandleRecord = {
      owner: existing.owner,
      config: mergedConfig,
      ...(nextProfile ? { profile: nextProfile } : {}),
      ...(nextStorefront ? { storefront: nextStorefront } : {}),
      createdAt: existing.createdAt,
      updatedAt: Math.max(nowMs, existing.updatedAt + 1),
    };
    // 所有者 + baseline を atomic に再確認してから置換。updatedAt は serialize 前に確定し、
    // 成功時に同じ値を次の baseline として呼出側へ返す。
    const cas = await kvEval<number>(CAS_UPDATE, [key], [
      owner,
      String(expectedUpdatedAt),
      serializeHandleRecord(record),
    ]);
    if (!cas.ok) return { status: 'kv_error' };
    if (cas.value === 1) return { status: 'updated', record };
    if (cas.value === 2) return { status: 'updated', record, listing: 'index_full' };
    // 3 を下の 'taken' に落とさない (保存できたのに「取られている」と返さない)。
    if (cas.value === 3) return { status: 'updated', record, listing: 'delisted' };
    if (cas.value === -3) return { status: 'conflict' };
    return { status: 'taken' }; // 0/-1/-2: read 後に owner が変わった/消えた
  }

  // 更新として送られた (expectedUpdatedAt つき) のに記録のキーが無い = 読み込んだ後に削除された (公開の途中に一覧で
  // 削除・別のタブや端末で削除)。新規として作ると、削除した @handle が送った受取先のまま黙って戻り、支払いを受け付ける。
  // 作らずに競合を返す (取り直すなら新規の取得から送る)。壊れた記録 (キーはある) は今までと同じ taken を、claim に進まずに
  // 返す (claim に進むと、読んだ後に削除が入ったとき同じく作り直す)。
  if (expectedUpdatedAt !== undefined) {
    return { status: existingRes.value === null ? 'conflict' : 'taken' };
  }

  // 予約語の追加を既存 owner の更新/解放へ波及させず、新規 claim のみ拒否する。
  if (isReserved(handle)) return { status: 'reserved' };

  const record: HandleRecord = {
    owner,
    config,
    ...(cleanedProfile ? { profile: cleanedProfile } : {}),
    ...(storefront ? { storefront } : {}),
    createdAt: nowMs,
    updatedAt: nowMs,
  };
  const claim = await kvEval<number>(
    CLAIM_HANDLE,
    [key, ownerIndexKey(owner), shopLiveKey(handle)],
    [serializeHandleRecord(record), handle, String(MAX_HANDLES_PER_WALLET)],
  );
  if (!claim.ok) return { status: 'kv_error' };
  if (claim.value === 1) return { status: 'created', record };
  if (claim.value === 2) return { status: 'created', record, listing: 'index_full' };
  if (claim.value === 3) return { status: 'created', record, listing: 'delisted' };
  if (claim.value === -2) {
    // Lua の上限判定は raw LLEN。過去に残った stale/重複は Set dedup する
    // listHandlesForOwner より多く数え、実一覧が上限未満でも limit になり得る。既存分の
    // lazy repair は別途とし、今後の stale は release Lua の LREM で増やさない。
    return { status: 'limit' };
  }
  return { status: 'taken' }; // 0: EVAL 前に別 claim が確保
}

export type ReleaseStatus =
  | 'released'
  | 'not_found'
  | 'forbidden'
  | 'kv_unavailable'
  | 'kv_error';

/** handle を解放 (所有者のみ)。所有者確認と handle/index/live の削除を atomic に行う。 */
export async function releaseHandle(input: {
  handle: string;
  owner: string;
}): Promise<ReleaseStatus> {
  if (!isKvConfigured()) return 'kv_unavailable';
  const { handle, owner } = input;

  // 解放直前の shop:live PATCH が release 後の retry で live key を再作成する狭い race は残る。
  // 完全に閉じるには不変の所有世代 claimId が必要だが、schema 追加は今回の E1 では見送る。
  // 所有者一致を atomic に確認し、handle・index・live をまとめて削除する。
  const cas = await kvEval<number>(
    RELEASE_HANDLE,
    [handleKey(handle), ownerIndexKey(owner), shopLiveKey(handle)],
    [owner, handle],
  );
  if (!cas.ok) return 'kv_error';
  if (cas.value === 0) return 'forbidden';
  if (cas.value !== 1) return 'not_found';
  return 'released';
}

// --- 運営が AI 向けのお店の検索の掲載を外す・戻す (外部の監査 M-05・plans/m05-shop-delist.md) ---
//
// 外すと: 枠 (shops:agent-index) と summary から消し、印 (持ち主) と記録を付ける。印の持ち主が今の持ち主と同じ間は、
// 店主が保存し直しても syncagent が 3 を返して枠に戻らない。お店のページと注文は止めない (record に触れない)。
// 取り消すと: 印・記録・summary の写しを消す。外したときから保存し直していない (updatedAt が写しと同じ) 同じ持ち主の
// 掲載を選んでいるお店で、枠に空きがあれば、写しをそのまま戻して枠の先頭へ (外す前と同じ状態)。枠が満杯なら印・記録・
// 写しをそのまま残す (空きができてから取り消し直すと戻る)。それ以外のお店は、店主が次に保存したときに今の形で検索に戻る。

export type AgentShopDelistReason = 'flood' | 'content' | 'other';
export const AGENT_SHOP_DELIST_REASONS: readonly AgentShopDelistReason[] = ['flood', 'content', 'other'];

// handle の record の key は handleKey と同じ ('handle:' + handle)。
// KEYS なし。ARGV[1] = 記録の JSON (その回の全件に共通)・ARGV[2..] = handle。handle ごとの戻り:
// 1 = 枠から外して印を付けた / 2 = 枠には居なかった・印だけ付けた (どちらも検索用 summary があれば写しを取っておく。
//   summary が無いとき、同じ持ち主に付いていた印の写しは残す: 同じお店を 2 回外しても、1 回目の写しで戻せるように) /
// 3 = record が無い・壊れている (持ち主が分からないので印は付けない)・枠だけ空けた / 0 = 何も無かった。
// pcall(cjson.decode) は RELEASE_HANDLE と同じ形: 壊れた 1 件の record が、同じ回のほかの件を巻き込んで EVAL ごと
// 落ちるのを断つ。印・記録・写しを書いてから枠と summary を消す (途中の redis.call が落ちても、summary だけ消えて
// 写しの無い状態を作らない)。持ち主は EVAL の時点の record から読む。応答を読めなかったときに同じ内容を送り直すと、その間に
// handle が別の人に渡っていれば別の人のお店を外しうるので、運営は一覧を読み直して選び直す (手順書 §16.11)。
const DELIST_AGENT_SHOPS =
  "local idx='" + AGENT_SHOP_INDEX_KEY + "'; local dk='" + AGENT_SHOP_DELISTED_KEY + "'; " +
  "local mk='" + AGENT_SHOP_DELISTED_META_KEY + "'; local out={}; " +
  'for i=2,#ARGV do local h=ARGV[i]; local owner=false; ' +
  "local c=redis.call('GET','handle:'..h); " +
  "if c then local ok,o=pcall(cjson.decode,c); if ok and type(o)=='table' and type(o.owner)=='string' then owner=string.lower(o.owner) end end; " +
  "local sk='shops:summary:'..h; local sv=redis.call('GET',sk); " +
  "if owner then local prev=redis.call('HGET',dk,h); redis.call('HSET',dk,h,owner); redis.call('HSET',mk,h,ARGV[1]); " +
  "if sv then redis.call('SET','shops:agent-delisted:summary:'..h,sv) elseif prev~=owner then redis.call('DEL','shops:agent-delisted:summary:'..h) end end; " +
  "local removed=redis.call('LREM',idx,0,h); redis.call('DEL',sk); " +
  'if owner then if removed>0 then out[#out+1]=1 else out[#out+1]=2 end ' +
  'else if removed>0 then out[#out+1]=3 else out[#out+1]=0 end end end; ' +
  'return out';

// ARGV[1..] = handle。handle ごとの戻り:
// 1 = 印を外して、外したときの summary の写しをそのまま枠に戻した / 2 = 満杯で戻せない (何も変えない) /
// 4 = 印だけ外した (外した後に店主が保存し直した・掲載をやめた・持ち主が違う・record が無い・壊れている・写しが無い) /
// 0 = 印が無かった。
// 枠に戻すのは「外したときから record が変わっていない」とき (写しの updatedAt と今の record の updatedAt が同じ。どちらも
// 数であることを確かめる: 両方に updatedAt が無い (nil == nil) 古い record を「変わっていない」と読まない) だけで、
// そのときは外す前とまったく同じ状態 (枠と summary) に戻す。summary を作り直さない: 作り直すと店主の保存の道と違う形に
// なりうる (公開の検索が受け付けない summary で枠を使い続ける) ため。変わっていたら印だけ外し、お店は店主が次に保存した
// ときに今の形で検索に戻る。全部を 1 本の EVAL で行う (TS で先に読まない = 読んでから書くまでの間の変化が無い)。
// 持ち主が違う (handle が別の人に渡った) ときは古い印と写しだけを消し、今の持ち主のお店の枠・順位・summary に触れない。
// 消すときは写し・記録・印の順 (印が最後): 途中の redis.call が落ちても「写しがあれば印がある」を崩さない。
const RELIST_AGENT_SHOPS =
  "local idx='" + AGENT_SHOP_INDEX_KEY + "'; local dk='" + AGENT_SHOP_DELISTED_KEY + "'; " +
  "local mk='" + AGENT_SHOP_DELISTED_META_KEY + "'; local out={}; " +
  'for i=1,#ARGV do local h=ARGV[i]; local res=0; ' +
  "local owner=redis.call('HGET',dk,h); " +
  "if owner then local ck='shops:agent-delisted:summary:'..h; local saved=redis.call('GET',ck); local back=false; " +
  "local c=redis.call('GET','handle:'..h); " +
  'if c and saved then local ok,o=pcall(cjson.decode,c); local sok,sv=pcall(cjson.decode,saved); ' +
  "if ok and sok and type(o)=='table' and type(sv)=='table' and type(o.owner)=='string' and string.lower(o.owner)==owner " +
  "and type(o.storefront)=='table' and o.storefront.agentListing==true and type(o.updatedAt)=='number' and o.updatedAt==sv.updatedAt then back=true end end; " +
  "if back then local members=redis.call('LRANGE',idx,0,-1); local found=false; " +
  'for _,v in ipairs(members) do if v==h then found=true; break end end; ' +
  'if not found and #members>=' + AGENT_SHOP_INDEX_MAX + ' then res=2 ' +
  "else redis.call('LREM',idx,0,h); redis.call('LPUSH',idx,h); redis.call('SET','shops:summary:'..h,saved); " +
  "redis.call('DEL',ck); redis.call('HDEL',mk,h); redis.call('HDEL',dk,h); res=1 end " +
  "else redis.call('DEL',ck); redis.call('HDEL',mk,h); redis.call('HDEL',dk,h); res=4 end end; " +
  'out[#out+1]=res end; ' +
  'return out';

export type DelistOutcome = 'delisted' | 'marked' | 'slot_freed' | 'not_found';
export type RelistOutcome = 'relisted' | 'index_full' | 'unmarked' | 'not_marked';

const DELIST_OUTCOMES: Readonly<Record<number, DelistOutcome>> = {
  1: 'delisted',
  2: 'marked',
  3: 'slot_freed',
  0: 'not_found',
};
const RELIST_OUTCOMES: Readonly<Record<number, RelistOutcome>> = {
  1: 'relisted',
  2: 'index_full',
  4: 'unmarked',
  0: 'not_marked',
};

export type AgentShopBatchResult<T> =
  | { ok: true; results: { handle: string; result: T }[] }
  | { ok: false; reason: 'kv_unavailable' | 'kv_error' };

// EVAL の応答を handle ごとの結果に読む。数・種類が合わない応答は「外れたか分からない」= kv_error にする
// (成功に読ませない)。
function readBatchReply<T>(
  handles: readonly string[],
  value: unknown,
  table: Readonly<Record<number, T>>,
): AgentShopBatchResult<T> {
  if (!Array.isArray(value) || value.length !== handles.length) return { ok: false, reason: 'kv_error' };
  const results: { handle: string; result: T }[] = [];
  for (let i = 0; i < handles.length; i++) {
    const code = value[i];
    const result = typeof code === 'number' ? table[code] : undefined;
    if (result === undefined) return { ok: false, reason: 'kv_error' };
    results.push({ handle: handles[i], result });
  }
  return { ok: true, results };
}

/**
 * 運営が掲載を外す。handles は呼出側が形を確かめ・重複を除いた 1〜AGENT_SHOP_ADMIN_BATCH_MAX 件。
 * 記録の JSON は TS で作って渡す (Lua で cjson.encode しない = 数値の書式と空配列の罠を踏まない)。
 */
export async function delistAgentShops(input: {
  handles: readonly string[];
  by: string;
  reason: AgentShopDelistReason;
  note?: string;
  at: number;
}): Promise<AgentShopBatchResult<DelistOutcome>> {
  if (!isKvConfigured()) return { ok: false, reason: 'kv_unavailable' };
  const meta = JSON.stringify({
    at: input.at,
    by: input.by.toLowerCase(),
    reason: input.reason,
    ...(input.note ? { note: input.note } : {}),
  });
  const res = await kvEval<unknown>(DELIST_AGENT_SHOPS, [], [meta, ...input.handles]);
  if (!res.ok) return { ok: false, reason: 'kv_error' };
  return readBatchReply(input.handles, res.value, DELIST_OUTCOMES);
}

/** 運営が外した掲載を戻す。handles は呼出側が形を確かめ・重複を除いた 1〜AGENT_SHOP_ADMIN_BATCH_MAX 件。 */
export async function relistAgentShops(input: {
  handles: readonly string[];
}): Promise<AgentShopBatchResult<RelistOutcome>> {
  if (!isKvConfigured()) return { ok: false, reason: 'kv_unavailable' };
  const res = await kvEval<unknown>(RELIST_AGENT_SHOPS, [], [...input.handles]);
  if (!res.ok) return { ok: false, reason: 'kv_error' };
  return readBatchReply(input.handles, res.value, RELIST_OUTCOMES);
}
