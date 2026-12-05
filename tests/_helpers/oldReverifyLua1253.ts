// 監査 R2-H-01 の b の移行の検査用: 1 つ前の版 (#1253 = 公開待ちの LIST を読む・移す・消す側だけを配った版) の Lua を、
// 本番に配られた文字列のまま固定で持つ (main 88789c3d の lib/x402/registry.ts・lib/x402/reverify.ts を評価して書き出した)。
// deploy の間は古い関数 (登録・編集) と新しい cron が同じ KV を触る。tests/app/api/cron-reverify-index-public-only-lua.test.ts が
// 混ぜて流し、どちらの順でも id が 1 つの LIST に 1 つだけ (P3) に戻ることを確かめる。ここは直さない (古い版の事実)。
// KEYS と ARGV の並び (古い版):
//   CAS_CREATE: KEYS = [resource, index, merchant の一覧, 台帳, claim, 旧台帳] / ARGV = [doc, id, 上限, 台帳を継いだ doc]
//   CAS_UPDATE: KEYS = [resource, 新 claim, 旧 claim, 台帳, 旧台帳, index] / ARGV[1..15] (今の版と同じ並び)
//   CAS_EXTERNAL_REVERIFY: KEYS = [resource, 台帳, claim, 公開待ちの LIST, index] / ARGV[1..9] (今の版の ARGV[10] が無い)
export const OLD_1253_CAS_CREATE =
  "local function claimAvailable(key,id) local held=redis.call('GET',key); if held and held~=id then " +
  "local raw=redis.call('GET','x402:resource:'..held); if raw then local " +
  "valid,claimed=pcall(cjson.decode,raw); if not valid or type(claimed)~='table' or " +
  "type(claimed.active)~='boolean' then return -6 end; if claimed.active then return -5 end; end; end; " +
  "return 1; end; local cap=tonumber(ARGV[3]); if redis.call('LLEN',KEYS[3])>=cap then return -2 end; " +
  'local claim=claimAvailable(KEYS[5],ARGV[2]); if claim~=1 then return claim end; local doc=ARGV[1]; ' +
  "local code=1; if redis.call('EXISTS',KEYS[4])==1 or redis.call('EXISTS',KEYS[6])==1 then " +
  "doc=ARGV[4]; code=3 end; redis.call('SET',KEYS[1],doc); redis.call('SET',KEYS[5],ARGV[2]); " +
  "redis.call('LPUSH',KEYS[2],ARGV[2]); redis.call('LPUSH',KEYS[3],ARGV[2]); return code";
export const OLD_1253_CAS_UPDATE =
  "local c=redis.call('GET',KEYS[1]); if not c then return -1 end; local ok,o=pcall(cjson.decode,c); " +
  "if not ok then return -2 end; if type(o)~='table' or type(o.merchant)~='string' then return -2 end; " +
  'if string.lower(o.merchant)~=string.lower(ARGV[1]) then return 0 end; if o.active==false then ' +
  'return -3 end; if o.url~=ARGV[13] then return -4 end; local function claimAvailable(key,id) local ' +
  "held=redis.call('GET',key); if held and held~=id then local " +
  "raw=redis.call('GET','x402:resource:'..held); if raw then local " +
  "valid,claimed=pcall(cjson.decode,raw); if not valid or type(claimed)~='table' or " +
  "type(claimed.active)~='boolean' then return -6 end; if claimed.active then return -5 end; end; end; " +
  'return 1; end; if KEYS[2]~=KEYS[3] then local claim=claimAvailable(KEYS[2],ARGV[14]); if claim~=1 ' +
  'then return claim end; end; local toHead=false; if o.url~=ARGV[2] then o.verification=nil; if ' +
  "redis.call('EXISTS',KEYS[4])==1 or redis.call('EXISTS',KEYS[5])==1 then o.hidden=true; " +
  "o.pendingFirstVerification=nil elseif ARGV[15]=='1' and o.hidden~=true then o.hidden=true; " +
  'o.pendingFirstVerification=true; toHead=true end; end; o.url=ARGV[2]; o.description=ARGV[3]; ' +
  "o.priceJpyc=ARGV[4]; o.category=ARGV[5]; o.payTo=ARGV[6]; if ARGV[7]=='' then o.docsUrl=nil else " +
  "o.docsUrl=ARGV[7] end; if ARGV[8]=='' then o.license=nil else o.license=ARGV[8] end; if " +
  "ARGV[10]=='' then o.usdc=nil else o.usdc=cjson.decode(ARGV[10]) end; if ARGV[11]=='' then " +
  "o.title=nil else o.title=ARGV[11] end; if ARGV[12]=='' then o.trigger=nil else o.trigger=ARGV[12] " +
  'end; o.updatedAt=tonumber(ARGV[9]); local updated=cjson.encode(o); ' +
  "redis.call('SET',KEYS[1],updated); if toHead then redis.call('LREM',KEYS[6],0,ARGV[14]); " +
  "redis.call('LPUSH',KEYS[6],ARGV[14]) end; if KEYS[2]~=KEYS[3] then " +
  "redis.call('SET',KEYS[2],ARGV[14]); if KEYS[3]~='' and redis.call('GET',KEYS[3])==ARGV[14] then " +
  "redis.call('DEL',KEYS[3]) end; end; return updated";
export const OLD_1253_CAS_EXTERNAL_REVERIFY =
  "local c=redis.call('GET',KEYS[1]); if not c then return -1 end; local ok,o=pcall(cjson.decode,c); " +
  "if not ok or type(o)~='table' then return -2 end; if o.active~=true then return 0 end; if " +
  "o.url~=ARGV[1] then return -3 end; if ARGV[9]~='' and o.payTo~=ARGV[9] then return -5 end; if " +
  "type(o.verification)=='table' and o.verification.lastRunId==ARGV[3] then return -4 end; local " +
  "same=(type(o.verification)=='table' and o.verification.probedUrl==ARGV[1]); local " +
  'before=(o.hidden==true); local failures=0; local authFailures=0; local lastOk=nil; if same then ' +
  'failures=tonumber(o.verification.failures) or 0; authFailures=tonumber(o.verification.authFailures) ' +
  "or 0; lastOk=o.verification.lastOkAt; end; local hidden=before; if ARGV[4]=='ok' then failures=0; " +
  "hidden=false; lastOk=ARGV[2]; elseif ARGV[4]=='violation' then failures=failures+1; end; if " +
  "ARGV[4]=='violation' and failures>=3 then hidden=true end; if ARGV[5]=='clear' then authFailures=0; " +
  "elseif ARGV[5]=='block' then authFailures=authFailures+1; end; if ARGV[5]=='block' and " +
  'authFailures>=6 then hidden=true end; local ' +
  'v={lastCheckedAt=ARGV[2],failures=failures,lastRunId=ARGV[3],probedUrl=ARGV[1]}; if authFailures>0 ' +
  'then v.authFailures=authFailures end; if lastOk then v.lastOkAt=lastOk end; o.verification=v; ' +
  "o.hidden=hidden; local function claimAvailable(key,id) local held=redis.call('GET',key); if held " +
  "and held~=id then local raw=redis.call('GET','x402:resource:'..held); if raw then local " +
  "valid,claimed=pcall(cjson.decode,raw); if not valid or type(claimed)~='table' or " +
  "type(claimed.active)~='boolean' then return -6 end; if claimed.active then return -5 end; end; end; " +
  'return 1; end; local restoreBlocked=nil; if before and not hidden then local ' +
  'checked,claim=pcall(claimAvailable,KEYS[3],ARGV[8]); if not checked or claim~=1 then hidden=true; ' +
  "o.hidden=true; restoreBlocked='storage'; if checked and claim==-5 then restoreBlocked='url_taken' " +
  "end; end; end; if (not hidden) or (ARGV[4]=='violation' and failures>=3) or (ARGV[5]=='block' and " +
  'authFailures>=6) then o.pendingFirstVerification=nil end; ' +
  "redis.call('SET',KEYS[1],cjson.encode(o)); if before and not hidden then " +
  "redis.call('SET',KEYS[3],ARGV[8]) end; if before and not hidden then if " +
  "redis.call('LREM',KEYS[4],0,ARGV[8])>0 then redis.call('LREM',KEYS[5],0,ARGV[8]); " +
  "redis.call('LPUSH',KEYS[5],ARGV[8]) end; end; if hidden and o.pendingFirstVerification~=true then " +
  "redis.call('SET',KEYS[2],ARGV[6],'EX',ARGV[7]) end; if restoreBlocked then return " +
  'cjson.encode({failures=failures,authFailures=authFailures,before=before,after=hidden,restoreBlocked=' +
  'restoreBlocked}) end; return cjson.encode({failures=failures,authFailures=authFailures,before=before' +
  ',after=hidden})';
