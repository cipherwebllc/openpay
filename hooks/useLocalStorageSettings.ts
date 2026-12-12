'use client';

// LocalStorage 永続化 + sanitize 付き hydration の共通 hook。
// useQrSettings / useTipSettings / useMobileOrderDraft / useProductPresets / useOrderLinkSettings / useHandleProfileDraft の共通基盤。
// - 初回 mount で保存値を読み → sanitize → hydrated=true。hydrated=false の間は書かない (既定値で保存値を消さない)。
// - 保存値が無い・旧形式や不正値を含む (sanitize で変わる) ときは、読み込み直後に 1 度書いて移行を保存に残す。
//   このときも土台は書く直前に読み直した保存値 (を sanitize したもの) で、読み込んでから書くまでに別のタブが書いた
//   値を既定値で消さない。
//
// 同じ設定を複数のタブで開いても、古いタブの値で別のタブの変更を上書きしない (第 7 回レビュー D10)。
// - 同期の単位は設定の 1 段目のキー。ただし組で意味を持つキー (受取先とその由来・通貨とチェーンと支払い方法 など。
//   各 hook が rules.groups で宣言する) は組を 1 つの単位にする: 片方だけを別のタブの値にすると意味が変わるため。
// - 単位ごとに「このタブが保存値と最後に揃えた値」(base) を持つ。settings と base が食い違う単位だけが、このタブで
//   変えた (まだ保存していない) 項目。
// - 保存は「最新の保存値を読み直す → このタブで変えた単位だけを重ねる → 書く」。Web Locks があれば key ごとの
//   ロックの中で行い、別のタブの読み直しと書き込みが交差しない (ほぼ同時に書いても片方の変更が消えない)。
//   Web Locks が無い・拒否されたときは同じ書き込みをロックなしで行う (設定全体を書いていた従来より悪くならない)。
//   1 つのキーに一覧が丸ごと入っている設定 (レジの商品) は、各 hook が rules.rebase を宣言すると、別のタブがそのキーを
//   書き換えていたときに、このタブの変更 (画像だけ) を最新の一覧の同じ行に重ねて書く (別のタブの改名・並べ替え・削除を残す)。
//   書けたときだけ base を進める (保存に失敗したら、次の変更のときにもう一度書く)。重ねた結果の組み合わせが崩れる
//   (宣言していない組の片方ずつが混ざり sanitize で直される) なら書かず、このタブの未保存の変更を取り下げて最新の
//   保存値を取り込む (再読み込みで黙って直される値を保存しない)。
// - 別のタブの変更を取り込むのは、このタブが前面に戻ったとき (focus / visibilitychange) だけ。storage イベントや
//   BroadcastChannel で即座には取り込まない: 別のタブで受取先を打っている途中の値 (ENS 名の打ちかけ等) が、この
//   タブで客に見せている QR に流れ込むため。前面に戻ったとき (= 店主がこのタブを操作するとき) には打ち終わっている。
//   書いた直後にも取り込まない (接続ウォレットの切り替えに追従する自動補完など、前面にないタブも書くため)。
//   会計の途中 (呼び出し側が holdImport で知らせる: 金額を入れた・カートに商品がある・QR を見せている) は取り込みを
//   保留し、会計が終わったら 1 度取り込む。金額やカートは通貨を持たない数字なので、途中で別のタブの通貨・受取先を
//   取り込むと、同じ数字のまま別の通貨・別の宛先の QR になる (500 円のつもりが 500 ドル)。
// - 取り込むのは、sanitize を通しても変わらず、rules.importable を満たす (受取先なら確定した値 = 空欄・打ちかけでない)
//   単位だけ。受取先が空欄になると接続ウォレットからの自動補完が走り、受取先が別のウォレットに変わってしまうため。
//   このタブに未保存の変更がある単位には触れず、取り込むと組み合わせが崩れるなら取り込まない。消えた・壊れた保存値も
//   取り込まない。取り込まなかった単位は base も進めないので、このタブが古い値で書き戻すことはない。
// - このタブだけの下書き (own・プロフの @handle の編集と公開の待ち・hooks/useHandleProfileDraft): 共有の保存値には「何の下書きか」
//   が無いので、別のタブが別の @handle の下書きを書くと、単位ごとの取り込みでは区別できない (受取先が混ざり、別の @handle の
//   受取先のまま公開を更新する)。own に入るときの下書き (このタブの新規作成の下書き) は hook が退避し (stash)、own の間は
//   退避だけを保存値に書く (own の間の下書き = 編集中の @handle の内容は書かない)。保存値からは何も取り込まない (共有の保存値は、
//   新規作成の下書きだけになる)。退避は own に入るときにだけ取る。own を外すときは退避から戻すので、戻した下書きは退避と
//   揃えた base から単位ごとの同期に戻る。own にするかは state の更新関数の中で決めるので、
//   入れ替えと前面に戻る取り込みがどの順で並んでも隙間が無い。ほかの hook は enterOwn・holdOwn を呼ばないので、own は立たず
//   今までと同じ。
// - まだ画面に出ていない更新があるか (settled): 頼んだ更新の数と、画面に出た状態が数えた更新の数を比べる。プロフは、画面に出て
//   いない更新 (前面に戻った取り込み・保存の完了・同じ瞬間の入力) がある間に押されたボタンを受け付けない。送る下書き (画面の値)
//   と、公開の後に結び付く下書き (state の値) を必ず同じにするため。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { logger } from '@/lib/logger';
import { safeGet, safeSet } from '@/lib/storage';

type Stored = Record<string, unknown>;

/**
 * 別のタブとの同期の決まり (各 hook がモジュールの定数で渡す・参照が変わると読み直しになる)。
 * - groups: 組で意味を持つキー。保存も取り込みも組ごとに行う (片方だけが別のタブの値にならない)。
 * - importable: 別のタブの値をこのタブに取り込んでよいか (sanitize とは別の「確定した値か」)。false の値を含む組は取り込まない。
 */
export type SettingsSyncRules<T> = {
  groups?: readonly (readonly (keyof T & string)[])[];
  importable?: { readonly [K in keyof T]?: (value: T[K]) => boolean };
  /**
   * 書くときに、このタブが揃えた後で別のタブがそのキーを書き換えていた (土台にした保存値 ≠ base) なら、このタブの変更を最新の
   * 保存値に重ね直す (キーごと・純関数・組 groups のキーには使わない)。local はこのタブの値、base はこのタブが最後に揃えた値、
   * latest は最新の保存値 (base と latest は保存の JSON のままの値なので、形を確かめてから使う)。重ね直せないときは null を
   * 返す (従来どおりこのタブの値で書く)。重ね直した値は保存に書き、書けたら、sanitize を通しても変わらず importable を満たす
   * ときだけ画面と保存の基準 (base) の両方に入れる (次の書き込みでこのタブの古い値に戻さない)。満たさない (別のタブの打ちかけの
   * 値・壊れた値を含む) ときは、画面はこのタブの値のまま、base もこのタブの値にする (保存した値は書き戻さない)。
   * 使うのは、1 つのキーに丸ごと入っている一覧 (レジの商品) の、取り込みを保留している間に届いた変更 (画像のアップロードの
   * 結果) を、別のタブの改名・並べ替え・行の削除を消さずに書くため。
   */
  rebase?: { readonly [K in keyof T]?: (local: T[K], base: unknown, latest: unknown) => T[K] | null };
};

function isStored(value: unknown): value is Stored {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 行の一覧 (各行に文字列の id) の rebase (SettingsSyncRules.rebase): このタブの変更が「base と同じ行・同じ順のまま、field だけ」
 * なら、その変更を最新の一覧の同じ id の行の field だけに重ねる (別のタブの改名・並べ替え・行の削除・追加は残り、消えた行には
 * 入れない)。別のタブも同じ行の field を変えていた (最新 ≠ base) ら、保存済みの値を残す。field 以外の変更 (名前・並べ替え・
 * 追加・削除) を含む・形が読めないときは null (従来どおりこのタブの一覧で書く)。
 */
export function rebaseRowField<Row extends { id: string }>(field: Exclude<keyof Row, 'id'> & string) {
  return (local: Row[], base: unknown, latest: unknown): Row[] | null => {
    if (!Array.isArray(local) || !Array.isArray(base) || !Array.isArray(latest)) return null;
    if (local.length !== base.length) return null;
    const changes = new Map<string, { from: unknown; to: unknown }>();
    for (let index = 0; index < local.length; index += 1) {
      const mine = local[index] as unknown as Stored;
      const synced = base[index] as unknown;
      if (!isStored(mine) || !isStored(synced) || typeof mine.id !== 'string' || synced.id !== mine.id) return null;
      const { [field]: mineValue, ...mineRest } = mine;
      const { [field]: syncedValue, ...syncedRest } = synced;
      if (!sameJson(mineRest, syncedRest)) return null;
      if (!sameJson(mineValue, syncedValue)) changes.set(mine.id, { from: syncedValue, to: mineValue });
    }
    if (changes.size === 0) return null;
    if (!latest.every((row) => isStored(row) && typeof row.id === 'string')) return null;
    return (latest as Stored[]).map((row) => {
      const change = changes.get(row.id as string);
      if (!change || !sameJson(row[field], change.from)) return row;
      const next: Stored = { ...row };
      if (change.to === undefined) delete next[field];
      else next[field] = change.to;
      return next;
    }) as unknown as Row[];
  };
}

const NO_RULES: SettingsSyncRules<never> = {};

type Synced<T> = {
  settings: T;
  /** 保存値のうち、このタブ (own の間は退避) が最後に揃えた値 (キーごと)。 */
  base: Stored;
  /** この状態までに数えた更新の数 (どの更新も 1 つ数える・settled が画面に出ていない更新を知るため)。 */
  applied: number;
} & (
  | { own: false; stash: null }
  /**
   * このタブだけの下書き (own): settings は保存値に書かず、保存値から何も取り込まない。stash = own に入ったときの下書き (own を
   * 外すときに戻す元・own の間はこれを保存値に書く)。
   */
  | { own: true; stash: T }
);

/** 保存値と同期する下書き (own の間は退避・それ以外は画面の下書き)。 */
function sharedDraft<T>(s: Synced<T>): T {
  return s.own ? s.stash : s.settings;
}

/** 保存値を JSON の object として読む。無い・読めない・object でない (配列・文字列・null) は null。 */
function readStored(key: string): Stored | null {
  const value = safeGet<unknown>(key, null);
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Stored)
    : null;
}

/** JSON として同じ値か (object のキーの順序と undefined のプロパティは区別しない = 保存したときと同じ見方)。 */
function sameJson(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, (v as Stored)[k]]),
        )
      : v,
  );
}

/** 2 つの object で値 (JSON として) が違うキー。片方にしか無いキーも含む。 */
function changedKeys(a: Stored, b: Stored): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => !sameJson(a[k], b[k]));
}

function assign(target: Stored, key: string, source: Stored): void {
  if (source[key] === undefined) delete target[key];
  else target[key] = source[key];
}

/** keys を同期の単位 (宣言された組・それ以外は 1 キー) に広げる。 */
function unitsOf<T>(keys: readonly string[], rules: SettingsSyncRules<T>): string[][] {
  const units: string[][] = [];
  const seen = new Set<string>();
  for (const k of keys) {
    if (seen.has(k)) continue;
    const unit = [...(rules.groups?.find((g) => (g as readonly string[]).includes(k)) ?? [k])];
    for (const u of unit) seen.add(u);
    units.push(unit);
  }
  return units;
}

/** next で sanitize に直されるキーのうち、local でも ground (土台にした保存値) でも直されなかったもの = 重ねて崩れたものがあるか。 */
function mixBreaks<T>(next: Stored, local: Stored, ground: Stored, sanitize: (loaded: Partial<T>) => T): boolean {
  const sn = sanitize(next as Partial<T>) as Stored;
  const sl = sanitize(local as Partial<T>) as Stored;
  const sg = sanitize(ground as Partial<T>) as Stored;
  return Object.keys(sn).some(
    (k) => !sameJson(sn[k], next[k]) && sameJson(sl[k], local[k]) && sameJson(sg[k], ground[k]),
  );
}

/**
 * 保存値 (remote) のうち、このタブが揃えた値 (base) から変わった単位を取り込む。純関数 (state の更新関数の中で呼ぶ)。
 * - このタブに未保存の変更がある単位は取り込まない (組ごとこのタブの値のまま・後で組ごと書かれる)。
 * - sanitize を通すと変わる値 (不正値・消えた必須キー) や rules.importable を満たさない値を含む単位は取り込まない。
 * - 取り込んだ結果、sanitize で直される項目が増える (組み合わせが崩れる) なら何も取り込まない。
 */
function mergeRemote<T>(
  cur: Synced<T>,
  remote: Stored,
  sanitize: (loaded: Partial<T>) => T,
  rules: SettingsSyncRules<T>,
): Synced<T> {
  const settings = cur.settings as Stored;
  const changed = changedKeys(remote, cur.base);
  if (changed.length === 0) return cur;
  const canonical = sanitize(remote as Partial<T>) as Stored;
  const importable = rules.importable as Record<string, ((value: unknown) => boolean) | undefined> | undefined;

  const nextSettings: Stored = { ...settings };
  const nextBase: Stored = { ...cur.base };
  let applied = false;
  for (const unit of unitsOf(changed, rules)) {
    if (unit.some((k) => !sameJson(settings[k], cur.base[k]))) continue;
    const valid = unit.every(
      (k) => sameJson(canonical[k], remote[k]) && (importable?.[k]?.(remote[k]) ?? true),
    );
    if (!valid) continue;
    for (const k of unit) {
      assign(nextSettings, k, remote);
      assign(nextBase, k, remote);
    }
    applied = true;
  }
  if (!applied) return cur;
  const before = sanitize(settings as Partial<T>) as Stored;
  const after = sanitize(nextSettings as Partial<T>) as Stored;
  const broken = Object.keys(after).some(
    (k) => !sameJson(after[k], nextSettings[k]) && sameJson(before[k], settings[k]),
  );
  if (broken) return cur;
  return { ...cur, settings: nextSettings as T, base: nextBase };
}

function lockName(storageKey: string): string {
  return `openpay:settings-write:${storageKey}`;
}

export function useLocalStorageSettings<T extends object>(
  storageKey: string,
  defaultValue: T,
  sanitize: (loaded: Partial<T>) => T,
  rules: SettingsSyncRules<T> = NO_RULES as SettingsSyncRules<T>,
  holdImport = false,
) {
  const [synced, setSynced] = useState<Synced<T>>(() => ({
    settings: defaultValue,
    base: {},
    own: false,
    stash: null,
    applied: 0,
  }));
  const [hydrated, setHydrated] = useState(false);
  // 描画が確定した最新の状態 (ロックの中の書き込みが読む)。
  const syncedRef = useRef(synced);
  // 画面に出ている状態 (描画の確定 = layout で入れる) と、頼んだ更新の数 (同期に数える)。settled が比べる。
  const renderedRef = useRef(synced);
  const queuedRef = useRef(0);
  // ロック待ちの書き込みがある (重ねて頼まない・ロックの中で最新の状態をまとめて書く)。
  const writeQueuedRef = useRef(false);
  // 読み込んだときの保存値と、読み込み直後の移行の書き込みがまだか。
  const loadedRef = useRef<Stored | null>(null);
  const migrateRef = useRef(false);
  // 会計の途中で取り込みを保留しているか (holdImport の最新値) と、保留中に前面に戻った (会計が終わったら取り込む) か。
  const holdImportRef = useRef(holdImport);
  const importDeferredRef = useRef(false);

  // state の更新はすべてここを通す (頼んだ数と、反映した数を数える)。変わらない更新も新しい状態にする: 同じ状態を返すと React が
  // 描画を省き、画面に出た状態の数が頼んだ数に追いつかなくなる (settled がずっと false)。
  const update = useCallback((fn: (cur: Synced<T>) => Synced<T>) => {
    queuedRef.current += 1;
    setSynced((cur) => ({ ...fn(cur), applied: cur.applied + 1 }));
  }, []);

  const setSettings = useCallback<Dispatch<SetStateAction<T>>>((next) => {
    update((cur) => {
      const settings =
        typeof next === 'function' ? (next as (prev: T) => T)(cur.settings) : next;
      return settings === cur.settings ? cur : { ...cur, settings };
    });
  }, [update]);

  /**
   * 下書きを next に入れ替え、このタブだけのものにする (プロフの「編集に入る」)。own でなければ今の下書きを退避する (編集から別の
   * 編集に移るときは、最初の退避を保つ)。
   */
  const enterOwn = useCallback((next: T) => {
    update((cur) => ({ ...cur, settings: next, own: true, stash: sharedDraft(cur) }));
  }, [update]);
  /** 今の下書きのまま、このタブだけのものにする (プロフの新しい @handle の公開を押したとき)。 */
  const holdOwn = useCallback(() => {
    update((cur) => ({ ...cur, own: true, stash: sharedDraft(cur) }));
  }, [update]);
  /**
   * own を外し、退避した下書き (own に入ったときの下書き) から restore で作った下書きに戻す (プロフの「編集をやめる」)。own の間の
   * 下書き (編集中の @handle の受取先など) は使わない。own でなければ何もしない。
   */
  const leaveOwn = useCallback((restore: (stashed: T) => T) => {
    update((cur) => (cur.own ? { ...cur, settings: restore(cur.stash), own: false, stash: null } : cur));
  }, [update]);
  /** 今の下書きのまま own を外し、単位ごとの同期に戻す (プロフの新しい @handle の公開が失敗したとき)。 */
  const releaseOwn = useCallback(() => {
    update((cur) => (cur.own ? { ...cur, own: false, stash: null } : cur));
  }, [update]);
  /** 頼んだ更新がすべて画面に出ているか (まだ出ていない更新がある間に押されたボタンを受け付けないため)。 */
  const settled = useCallback(() => renderedRef.current.applied === queuedRef.current, []);

  useEffect(() => {
    const stored = readStored(storageKey);
    const settings = sanitize((stored ?? {}) as Partial<T>);
    loadedRef.current = stored;
    migrateRef.current = stored === null || !sameJson(settings, stored);
    update((cur) => ({ ...cur, settings, base: settings as Stored }));
    setHydrated(true);
  }, [storageKey, sanitize, update]);

  const writeNow = useCallback(() => {
    // own の間は退避 (このタブの新規作成の下書き) を書き、このタブだけの下書きは書かない (ロックを待つ間に own になったときも)。
    const { base } = syncedRef.current;
    const local = sharedDraft(syncedRef.current) as Stored;
    const keys = unitsOf(changedKeys(local, base), rules).flat();
    const migrate = migrateRef.current;
    if (keys.length === 0 && !migrate) return;
    const latest = readStored(storageKey);
    let next: Stored;
    // rebase で最新の保存値に重ね直したキーと、その値 (書けたら画面と base にも入れる)。
    const rebased = new Map<string, unknown>();
    if (!latest) {
      // 保存値が無い・壊れているときは設定全体を書く (初めて開いたとき・従来と同じ)。
      next = { ...local };
    } else {
      // 移行がまだなら、読み込んでから誰も書いていなければ読み込んだ値 (の sanitize 済み) を、書いていれば最新の保存値を
      // sanitize したもの (別のタブの新しい値が残る) を土台にする。その上にこのタブで変えた単位だけを重ねる。
      const ground = !migrate
        ? latest
        : sameJson(latest, loadedRef.current)
          ? base
          : (sanitize(latest as Partial<T>) as Stored);
      next = { ...ground };
      const rebaseRules = rules.rebase as
        | Record<string, ((local: unknown, base: unknown, latest: unknown) => unknown) | undefined>
        | undefined;
      for (const k of keys) {
        // 別のタブがこのキーを書き換えていたら、決まり (rebase) があれば、このタブの変更を最新の保存値に重ね直す。
        const rebase = rebaseRules?.[k];
        if (rebase && k in ground && !sameJson(ground[k], base[k])) {
          const merged = rebase(local[k], base[k], ground[k]);
          if (merged !== null && merged !== undefined) {
            next[k] = merged;
            rebased.set(k, merged);
            continue;
          }
        }
        assign(next, k, local);
      }
      // 別のタブの値と混ざった (このタブの値だけではない) ときだけ、重ねた組み合わせが崩れていないかを確かめる。
      if (changedKeys(next, local).length > 0 && mixBreaks(next, local, ground, sanitize)) {
        // 崩れた組み合わせは書かない (再読み込みで sanitize が黙って直し、どちらの変更とも違う値になる)。このタブの
        // 未保存の変更を取り下げ、最新の保存値を取り込む (画面には実際に保存されている値を出す)。
        logger.warn('settings write conflict', { key: storageKey, keys });
        // 会計の途中なら保存値の取り込みは会計が終わってから (下の holdImport)。
        const held = holdImportRef.current;
        if (held) importDeferredRef.current = true;
        update((cur) => {
          // 読んだ後にこのタブだけの下書きにした (入れ替えた) なら、前の下書きの取り下げと取り込みを新しい下書きに当てない
          // (入れ替えた後の受取先を、前の下書きの base の値や別のタブの値に戻さない)。
          if (cur.own) return cur;
          const reverted: Stored = { ...(cur.settings as Stored) };
          for (const k of keys) assign(reverted, k, cur.base);
          const withdrawn = { ...cur, settings: reverted as T };
          return held ? withdrawn : mergeRemote(withdrawn, latest, sanitize, rules);
        });
        return;
      }
    }
    if (!safeSet(storageKey, next)) return;
    migrateRef.current = false;
    // 重ね直した値を画面に取り込めるか (保存に重ねることと、画面に出すことを分ける)。重ね直した値には別のタブの保存値がその
    // まま入っている (打ちかけの空の価格・壊れた値もありうる) ので、別のタブの値の取り込み (mergeRemote) と同じく、sanitize を
    // 通しても変わらず rules.importable を満たすときだけ画面に出す。
    const canonicalNext = rebased.size > 0 ? (sanitize(next as Partial<T>) as Stored) : null;
    const importable = rules.importable as Record<string, ((value: unknown) => boolean) | undefined> | undefined;
    const screenable = (k: string) =>
      canonicalNext !== null && sameJson(canonicalNext[k], next[k]) && (importable?.[k]?.(next[k]) ?? true);
    // 書いた単位だけを保存済みにする (それ以外の別のタブの変更は、前面に戻ったときに取り込む)。
    update((cur) => {
      const nextBase: Stored = { ...cur.base };
      for (const k of keys) assign(nextBase, k, next);
      // 読んだ後にこのタブだけの下書きにしたなら、書いた値は base (保存値と揃えた値) にだけ入れ、下書きには入れない (rebase で
      // 重ねた別のタブの値を、このタブだけの下書きに入れない)。
      if (rebased.size === 0 || cur.own) return { ...cur, base: nextBase };
      const settings: Stored = { ...(cur.settings as Stored) };
      for (const [k, value] of rebased) {
        if (settings[k] !== local[k]) {
          // 書く値を読んだ後にこのタブで変えていたら (読み直しから確定までの間の変更)、その値を残し、そのキーの base も進めない
          // (次の書き込みが、書いた値をもう一度「別のタブの変更」として見て重ね直す)。
          assign(nextBase, k, base);
        } else if (screenable(k)) {
          // 画面にも書いた値を出す (別のタブの改名・並べ替え・行の削除を見せ、次の書き込みで古い一覧に戻さない)。
          settings[k] = value;
        } else {
          // 画面には出せない (sanitize で直る行がある): 画面はこのタブの値のまま、base もこのタブの値にする (次の effect で
          // 保存した値を書き戻さない)。保存値が sanitize を通るようになったら、前面に戻ったときに今までどおり取り込む。
          assign(nextBase, k, local);
        }
      }
      return { ...cur, settings: settings as T, base: nextBase };
    });
  }, [storageKey, sanitize, rules, update]);

  const scheduleWrite = useCallback(() => {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks?.request) {
      writeNow();
      return;
    }
    if (writeQueuedRef.current) return;
    writeQueuedRef.current = true;
    void (async () => {
      try {
        await locks.request(lockName(storageKey), () => {
          writeQueuedRef.current = false;
          writeNow();
        });
      } catch (error) {
        // ロックを拒否されても (sandbox の iframe 等) 設定の保存そのものは止めない: ロックなしで同じ書き込みをする。
        logger.warn('settings lock failed', { key: storageKey, error });
        writeQueuedRef.current = false;
        writeNow();
      }
    })();
  }, [storageKey, writeNow]);

  useEffect(() => {
    syncedRef.current = synced;
  }, [synced]);
  // 書くのは保存値と同期する下書きか base が変わったときだけ (何も変えない更新・own の間の入力では書き直さない)。
  const shared = sharedDraft(synced);
  const { base } = synced;
  useEffect(() => {
    if (!hydrated) return;
    if (!migrateRef.current && changedKeys(shared as Stored, base).length === 0) return;
    scheduleWrite();
  }, [shared, base, hydrated, scheduleWrite]);

  const pullNow = useCallback(() => {
    const stored = readStored(storageKey);
    if (!stored) return;
    update((cur) => (cur.own ? cur : mergeRemote(cur, stored, sanitize, rules)));
  }, [storageKey, sanitize, rules, update]);

  // 取り込みを保留するかは、描画の確定 (layout) で反映する: effect まで待つと、保留を始めた描画の直後に前面へ戻った (focus)
  // ときに、まだ保留していない値で取り込んでしまう。
  useLayoutEffect(() => {
    holdImportRef.current = holdImport;
  }, [holdImport]);
  useLayoutEffect(() => {
    renderedRef.current = synced;
  }, [synced]);

  // 会計が終わったら (holdImport が外れたら)、保留していた取り込みを 1 度行う。
  useEffect(() => {
    if (holdImport || !importDeferredRef.current) return;
    importDeferredRef.current = false;
    pullNow();
  }, [holdImport, pullNow]);

  useEffect(() => {
    if (!hydrated) return;
    const pull = () => {
      if (document.visibilityState === 'hidden') return;
      if (holdImportRef.current) {
        importDeferredRef.current = true;
        return;
      }
      pullNow();
    };
    window.addEventListener('focus', pull);
    document.addEventListener('visibilitychange', pull);
    return () => {
      window.removeEventListener('focus', pull);
      document.removeEventListener('visibilitychange', pull);
    };
  }, [hydrated, pullNow]);

  return {
    settings: synced.settings,
    setSettings,
    hydrated,
    enterOwn,
    holdOwn,
    leaveOwn,
    releaseOwn,
    settled,
  };
}
