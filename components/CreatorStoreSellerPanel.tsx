'use client';

// 「プロフ」タブ内のデジタル商品管理。SIWE owner の商品一覧・作成/編集・販売停止と、
// 販売開始に必須の販売者情報を同じ場所で管理する。商品本文は一覧 API へ載せず、編集時だけ
// owner 限定 detail API から取得する。保存後は server の値を再取得し、楽観更新しない。

import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { deliveryFormatOf } from '@/lib/store/deliveryFormat';
import type { StoreUsageTerms } from '@/lib/store/usageTerms';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Store } from 'lucide-react';
import { env } from '@/lib/env';
import { screenWalletHeaders } from '@/lib/net/screenWalletHeader';
import { useSiweSession } from '@/hooks/useSiweSession';
import { SignInGate } from '@/components/SignInGate';
import { useStoreCacheScope } from '@/hooks/useStoreCacheScope';
import { useOrigin } from '@/hooks/useOrigin';
import { LICENSE_STANDARD_TERMS } from '@/lib/license/standardTerms';
import type { LicenseCreationTermsInput } from '@/lib/license/definition';
import { useImageBusyKeys } from '@/hooks/useImageUpload';
import { validLicenseForm } from '@/components/CreatorStoreLicenseFields';
import { SellerDisclosureSection } from './creator-store-seller/SellerDisclosureSection';
import { ProductListSection } from './creator-store-seller/ProductListSection';
import { ProductEditorSection } from './creator-store-seller/ProductEditorSection';
import { isProductConflict, requestJson, StoreRequestError } from './creator-store-seller/request';
import { editingStateOf, type EditingProductState, type ProductDetailResponse, type ProductForm, type ProductFormPatch, type ProductSummary, type ProductsResponse, type SellerDisclosure, type SellerForm, type SellerResponse } from './creator-store-seller/shared';

const EMPTY_PRODUCT_FORM: ProductForm = {
  productKind: 'digital',
  supply: '1',
  transferable: false,
  termsPreset: LICENSE_STANDARD_TERMS.version,
  termsUrl: '',
  termsVersion: '1',
  payTo: '',
  title: '',
  desc: '',
  emoji: '',
  imageUrl: '',
  deliveryUrl: '',
  galleryUrls: '',
  details: '',
  specs: '',
  demoUrl: '',
  usageCommercial: '',
  usageModify: '',
  usageRedistribute: '',
  usageNote: '',
  priceJpyc: '',
  contentKind: 'url',
  label: 'download',
  category: '',
  tags: '',
  listingHandle: '',
  featured: false,
  content: '',
  saleActive: false,
  usdcEnabled: true,
};

// 選ばなかった項目は送らない (= 記載なし)。
function usagePayloadOf(form: ProductForm): StoreUsageTerms | null {
  const usage: StoreUsageTerms = {
    ...(form.usageCommercial ? { commercial: form.usageCommercial } : {}),
    ...(form.usageModify ? { modify: form.usageModify } : {}),
    ...(form.usageRedistribute ? { redistribute: form.usageRedistribute } : {}),
    ...(form.usageNote.trim() ? { note: form.usageNote.trim() } : {}),
  };
  return Object.keys(usage).length ? usage : null;
}

const sameForm = (a: ProductForm, b: ProductForm) =>
  (Object.keys({ ...a, ...b }) as (keyof ProductForm)[]).every((key) => a[key] === b[key]);

const EMPTY_SELLER_FORM: SellerForm = {
  name: '',
  contact: '',
  disclosure: '',
  identityOnRequest: false,
};

function sellerFormOf(seller: SellerDisclosure | null): SellerForm {
  return seller
    ? {
        name: seller.name,
        contact: seller.contact,
        disclosure: seller.disclosure ?? '',
        identityOnRequest: seller.identityOnRequest === true,
      }
    : EMPTY_SELLER_FORM;
}

export function CreatorStoreSellerPanel({
  handle = null,
}: {
  handle?: string | null;
}) {
  if (!env.enableCreatorStoreUi) return null;
  return <EnabledCreatorStoreSellerPanel handle={handle} />;
}

function EnabledCreatorStoreSellerPanel({
  handle,
}: {
  handle: string | null;
}) {
  const t = useTranslations('CreatorStoreSeller');
  const guideLocale = useLocale();
  const { isSignedIn, sessionAddress } = useSiweSession();
  useStoreCacheScope(sessionAddress);

  return (
    <section
      aria-labelledby="creator-store-seller-heading"
      className="rounded-2xl bg-white p-5 shadow-card ring-1 ring-slate-200/70 print:hidden"
    >
      {/* 見出しは他のカード (あなたのページ・受け取り・プロフィール) と同じ小さな見出し。 */}
      <div>
        <div className="min-w-0">
          <h2
            id="creator-store-seller-heading"
            className="flex items-center gap-2 text-sm font-semibold text-slate-700"
          >
            <Store className="h-4 w-4 text-slate-400" aria-hidden />
            {t('heading')}
          </h2>
          <p className="mt-1 text-sm leading-relaxed text-slate-500">
            {t('intro')}
          </p>
          <p className="mt-1 text-sm">
            <Link
              href={`/${guideLocale}/guide/store`}
              prefetch={false}
              className="font-medium text-brand underline underline-offset-2 hover:text-brand-dark"
            >
              {t('guideLink')}
            </Link>
          </p>
        </div>
      </div>

      {!isSignedIn || !sessionAddress ? (
        <SignInGate className="mt-5" statement={t('signInStatement')} cta={t('signIn')} prompt={t('signInPrompt')} />
      ) : (
        // sessionAddress を key にして wallet 切替時に本文を含む全 local state を破棄する。
        <SignedInSellerPanel
          key={sessionAddress.toLowerCase()}
          sessionAddress={sessionAddress}
          handle={handle}
        />
      )}
    </section>
  );
}

function SignedInSellerPanel({
  sessionAddress,
  handle,
}: {
  sessionAddress: string;
  handle: string | null;
}) {
  const t = useTranslations('CreatorStoreSeller');
  const locale = useLocale();
  const origin = useOrigin();
  const queryClient = useQueryClient();
  const activeAddress = useRef<string | null>(sessionAddress.toLowerCase());
  useEffect(() => {
    activeAddress.current = sessionAddress.toLowerCase();
    // タブ移動や account 切替で unmount しても mutation は完了する。旧 observer の
    // refetch が別 account の cookie で取得しないよう失効させ、同 account の active query だけ更新する。
    return () => { activeAddress.current = null; };
  }, [sessionAddress]);
  const refreshMountedOwner = (kind: 'products' | 'seller', owner: string) => queryClient.invalidateQueries({
    queryKey: ['creator-store', kind],
    predicate: ({ queryKey }) => String(queryKey[2]).toLowerCase() === owner,
    refetchType: 'active',
  });
  const [sellerDraft, setSellerDraft] = useState<SellerForm | null>(null);
  const [sellerSaved, setSellerSaved] = useState(false);
  // 新規商品の掲載先は「いま編集中のプロフ (prop handle)」を既定にする —
  // @cipherweb 編集中の登録が @openpay_jp にも出る誤帰属の修正 (2026-08-04 user 裁定)。
  const emptyForm = useMemo<ProductForm>(
    () => ({
      ...EMPTY_PRODUCT_FORM,
      payTo: sessionAddress,
      listingHandle: handle ?? '',
    }),
    [handle, sessionAddress],
  );
  const [productForm, setProductForm] = useState<ProductForm>(emptyForm);
  // 開いたとき・保存できたときのフォーム。いまのフォームと違えば、未保存の入力がある。
  const baseForm = useRef<ProductForm>(emptyForm);
  // 選んだ画像のアップロードの途中か。届くまで productForm に入らないので、未保存の入力として別に見る。
  const { busy: imageBusy, setBusy: setImageBusy } = useImageBusyKeys();
  // フォームを別の商品・新規に入れ替えた回数。AI 出品アシスタントの key にして、前の商品の案と「元に戻す」の履歴を捨てる。
  const [formSession, setFormSession] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  // 通信の結果が届いたときに「今」編集している商品とフォームを見るため (届くまでに替わることがある)。描画を待たず、
  // フォームを入れ替えるのと同時に替える。
  const editingIdNow = useRef<string | null>(null);
  const formGeneration = useRef(0);
  const [editingProductState, setEditingProductState] =
    useState<EditingProductState | null>(null);
  // フォームを別の商品・新規に入れ替える。
  const replaceForm = (id: string | null, form: ProductForm, state: EditingProductState | null) => {
    editingIdNow.current = id;
    formGeneration.current += 1;
    baseForm.current = form;
    setEditingId(id);
    setEditingProductState(state);
    setProductForm(form);
    setFormSession((current) => current + 1);
  };
  // 開いた後に別の画面で変わっていて、保存か切り替えを断られた商品。mutation の状態は次の操作で消えるので、別に持つ。
  const [conflict, setConflict] = useState<{ id: string } | null>(null);
  const [productSaved, setProductSaved] = useState(false);
  // 商品のフォームは畳んで置く (プロフのタブの主役はプロフ・商品を足す人だけが開く)。編集を押したら開き、保存か
  // やめるで畳む。畳んでも入力中の値は残る (フォームは描いたまま)。
  const [editorOpen, setEditorOpen] = useState(false);
  // 一覧の「編集」を押すたびに増やす (フォームを画面に持って来る合図)。
  const [editorFocus, setEditorFocus] = useState(0);
  const [licenseValidationError, setLicenseValidationError] = useState(false);
  const isLicense = env.enableLicenseNftUi && productForm.productKind === 'license';
  const deliveryFormat = deliveryFormatOf(productForm);
  const licenseReadOnly = isLicense && editingId !== null;

  // 画面の本人を付けて呼ぶ (server がサインイン中の本人と照合する)。この部品は sessionAddress ごとに作り直される。
  const requestAsOwner = <T,>(url: string, init: RequestInit) =>
    requestJson<T>(url, { ...init, headers: { ...init.headers, ...screenWalletHeaders(sessionAddress) } });

  const productsQuery = useQuery({
    queryKey: ['creator-store', 'products', sessionAddress],
    queryFn: async (): Promise<ProductsResponse> => {
      const body = await requestAsOwner<ProductsResponse>(
        '/api/store/products',
        { cache: 'no-store' },
      );
      if (!Array.isArray(body.products) || !Number.isSafeInteger(body.max)) {
        throw new StoreRequestError(500, 'invalid_response');
      }
      return body;
    },
    retry: false,
    gcTime: 0,
  });

  const sellerQuery = useQuery({
    queryKey: ['creator-store', 'seller', sessionAddress],
    queryFn: async (): Promise<SellerResponse> =>
      requestAsOwner<SellerResponse>('/api/store/seller', {
        cache: 'no-store',
      }),
    retry: false,
    gcTime: 0,
  });

  const seller = sellerQuery.data?.seller ?? null;
  const sellerComplete = seller !== null;
  const sellerForm = sellerDraft ?? sellerFormOf(seller);
  const products = (productsQuery.data?.products ?? []).filter((product) => env.enableLicenseNftUi || product.productKind !== 'license');
  const maxProducts = productsQuery.data?.max ?? 12;
  const atLimit = products.length >= maxProducts;

  const updateSeller = (patch: Partial<SellerForm>) => {
    setSellerSaved(false);
    setSellerDraft((current) => ({
      ...(current ?? sellerFormOf(seller)),
      ...patch,
    }));
  };

  // patch は関数でもよい (最新のフォームから作る: 画像のアップロードの結果を、描画のときの値で上書きせずに足すため)。
  const updateProduct = (patch: ProductFormPatch) => {
    setProductSaved(false);
    setLicenseValidationError(false);
    // 編集中の商品を読み込み直している間に入力したら、届いた内容でその入力を消さない (知らせは残り、もう一度読み込める)。
    if (reloading.current) loadGeneration.current += 1;
    setProductForm((current) => ({ ...current, ...(typeof patch === 'function' ? patch(current) : patch) }));
  };

  const saveSeller = useMutation({
    gcTime: 0,
    onMutate: () => sessionAddress.toLowerCase(),
    mutationFn: async (form: SellerForm) =>
      requestAsOwner<SellerResponse>('/api/store/seller', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: form.name,
          contact: form.contact,
          disclosure: form.disclosure.trim() || null,
          // 選んだときだけ送る (送らなければ false = 今までの形で保存される)。
          ...(form.identityOnRequest ? { identityOnRequest: true } : {}),
        }),
      }),
    onSuccess: async (_data, _form, startedAddress) => {
      if (activeAddress.current !== startedAddress) return refreshMountedOwner('seller', startedAddress);
      const refreshed = await sellerQuery.refetch();
      if (refreshed.isSuccess) {
        setSellerDraft(null);
        setSellerSaved(true);
      }
    },
  });

  // 「編集をやめる」で、途中の読み込みの結果を捨てる (reset() は画面の状態から外すだけで、届いた結果の onSuccess は動く)。
  // 捨てないと、やめた後に一覧で販売を止めた商品の、止める前の値で編集が開き、次の保存で販売中に戻る。
  const loadGeneration = useRef(0);
  // 編集中の商品を読み込み直している途中。ボタンを押した時に立てる (描画を待つと、押した直後の入力を見落とす)。
  const reloading = useRef(false);
  const loadProduct = useMutation({
    gcTime: 0,
    onMutate: () => loadGeneration.current,
    mutationFn: async (id: string) => {
      const detail = await requestAsOwner<ProductDetailResponse>(
        `/api/store/products/${id}`,
        {
          cache: 'no-store',
        },
      );
      if (!detail.content) {
        throw new StoreRequestError(409, 'content_unavailable');
      }
      return { ...detail, content: detail.content };
    },
    onSuccess: ({ product, content }, _id, startedGeneration) => {
      if (startedGeneration !== loadGeneration.current) return;
      // 最新の内容を読み込めたので、この商品の前の保存・切り替えの失敗を残さない。
      setConflict(null);
      saveProduct.reset();
      clearToggleConflict(product.id);
      setProductSaved(false);
      setEditorOpen(true);
      setEditorFocus((current) => current + 1);
      replaceForm(product.id, {
        productKind: product.productKind ?? 'digital',
        supply: String(product.license?.supply ?? 1),
        transferable: product.license?.transferable ?? false,
        termsPreset: product.license
          ? product.license.termsUrl === LICENSE_STANDARD_TERMS.url && product.license.termsVersion === LICENSE_STANDARD_TERMS.version ? LICENSE_STANDARD_TERMS.version : undefined
          : LICENSE_STANDARD_TERMS.version,
        termsUrl: product.license?.termsUrl ?? '',
        termsVersion: product.license?.termsVersion ?? '1',
        payTo: product.payTo,
        title: product.title,
        desc: product.desc ?? '',
        details: product.details ?? '',
        specs: product.specs?.map(({ label, value }) => `${label}: ${value}`).join('\n') ?? '',
        demoUrl: product.demoUrl ?? '',
        usageCommercial: product.usage?.commercial ?? '',
        usageModify: product.usage?.modify ?? '',
        usageRedistribute: product.usage?.redistribute ?? '',
        usageNote: product.usage?.note ?? '',
        emoji: product.emoji ?? '',
        imageUrl: product.imageUrl ?? '',
        deliveryUrl: product.deliveryUrl ?? '',
        galleryUrls: product.galleryUrls?.join('\n') ?? '',
        priceJpyc: product.priceJpyc,
        contentKind: content.kind,
        label: product.label,
        category: product.category ?? '',
        tags: (product.tags ?? []).join(', '),
        listingHandle: product.handle ?? '',
        featured: product.featured === true,
        content: content.value,
        saleActive: product.saleActive,
        usdcEnabled: product.usdcEnabled === true,
      }, editingStateOf(product));
    },
  });

  const saveProduct = useMutation({
    gcTime: 0,
    onMutate: () => sessionAddress.toLowerCase(),
    mutationFn: async ({
      id,
      form,
      version,
    }: {
      id: string | null;
      form: ProductForm;
      version?: number;
      generation: number;
    }) =>
      requestAsOwner<{ ok: true; product: ProductSummary }>(
        id ? `/api/store/products/${id}` : '/api/store/products',
        {
          method: id ? 'PATCH' : 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(id && version !== undefined ? { expectedUpdatedAt: version } : {}),
            title: form.title,
            desc: form.desc.trim() || null,
            details: form.details.trim() || null,
            specs: form.specs.trim() ? form.specs.split(/\r?\n/).filter((line) => line.trim()).map((line) => {
              // 区切りは「直後が / でない最初のコロン」。素の URL 行 (https://…) を {label:'https', value:'//…'} に
              // 誤分割して公開しない — 区切れない行は value 空で送り、server の 400 で「ラベル: 値」を促す。
              const match = /^([^:：]*)[:：](?!\/)(.*)$/.exec(line);
              return match
                ? { label: match[1].trim(), value: match[2].trim() }
                : { label: line.trim(), value: '' };
            }) : null,
            demoUrl: form.demoUrl.trim() || null,
            // license 商品は専用の利用条件を持つので送らない (server も拒否する)。普通の商品は常に送り、空なら null で消す。
            ...(form.productKind === 'license' ? {} : { usage: usagePayloadOf(form) }),
            emoji: form.emoji.trim() || null,
            imageUrl: form.imageUrl.trim() || null,
            // Mutable delivery metadata stays outside the immutable license/content fields.
            // OFF omits it; ON preserves an empty string so editing can clear the destination.
            // 他の URL 欄と同じく前後の空白を除く (server は空白入りを拒否する・貼り付けた末尾の空白で保存できなかった 2026-11-09)。
            ...(env.enableStoreDeliveryTicketUi ? { deliveryUrl: form.deliveryUrl.trim() } : {}),
            galleryUrls: form.galleryUrls
              .split(/\r?\n/)
              .map((url) => url.trim())
              .filter(Boolean),
            ...(form.productKind === 'license' && id ? {} : {
              priceJpyc: form.priceJpyc,
              contentKind: form.contentKind,
              content: form.content,
            }),
            ...(form.productKind === 'license' && !id ? {
              productKind: 'license',
              payTo: form.payTo,
              license: {
                supply: Number(form.supply), transferable: form.transferable,
                ...(form.termsPreset === LICENSE_STANDARD_TERMS.version
                  ? { termsPreset: LICENSE_STANDARD_TERMS.version }
                  : { termsUrl: form.termsUrl.trim(), termsVersion: form.termsVersion.trim() }),
              } satisfies LicenseCreationTermsInput,
            } : {}),
            label: form.label,
            category: form.category || null,
            // カンマ区切り入力 → 配列 (検証は server 権威・storeMeta.parseHostedTags)
            tags: form.tags
              .split(/[,、]/)
              .map((tag) => tag.trim())
              .filter(Boolean),
            handle: form.listingHandle || null,
            featured: form.featured,
            ...(form.productKind === 'license' && id ? {} : { saleActive: form.productKind === 'license' ? false : form.saleActive }),
            // 新規 UI の既定 ON も含め、server の暗黙 default に依存せず常に明示する。
            usdcEnabled: form.productKind === 'license' ? false : form.usdcEnabled,
          }),
        },
      ),
    onSuccess: async (data, variables, startedAddress) => {
      if (activeAddress.current !== startedAddress) return refreshMountedOwner('products', startedAddress);
      // 保存を押したときのフォームが、まだ画面にあるか。保存を押した直後、一覧のボタンが止まる前に別の商品を開けることが
      // あるので、入れ替わった後に届いた結果では、いまのフォームの版・元の値・知らせを書き換えない。
      const sameEditor = () => variables.generation === formGeneration.current;
      const finishEditor = () => {
        if (!sameEditor()) return;
        replaceForm(null, emptyForm, null);
        setEditorOpen(false);
        setProductSaved(true);
      };
      // 新しい商品はサーバに作れた (201)。一覧の読み直しを待たずにフォームを空に戻し、保存できたと出す: 読み直しが
      // 失敗したときに新規のフォームを残すと、「再試行」の後にもう一度押した登録が同じ商品をもう 1 つ作る (作った商品は
      // 一覧に出る)。読み直しの後には出し直さない (その間に書き始めた次の商品の下書きに「保存しました」を並べない)。
      // 編集の保存は今までどおり、読み直せたときだけ戻す (失敗したら入力を残して保存し直せる)。
      if (variables.id === null) finishEditor();
      // 編集は保存できている。一覧の読み直しに失敗してフォームが残っても、保存した値を元に続けられるようにする
      // (版が古いままだと、保存し直しが自分の保存とぶつかる)。
      if (variables.id !== null) {
        if (sameEditor()) {
          // 送った値を元にする (保存の途中に足した入力は、未保存のまま)。
          baseForm.current = variables.form;
          setEditingProductState(editingStateOf(data.product));
          setConflict(null);
          // この商品の前の切り替えの失敗 (USDC の受取先など) は、保存できたので古い。フォームが入れ替わった後は
          // saveProduct.reset() でこの関数が古い描画のまま残り、toggleSale.variables も古いので、見ない。
          if (toggleSale.variables?.id === variables.id) toggleSale.reset();
        }
      }
      const refreshed = await productsQuery.refetch();
      if (refreshed.isSuccess && variables.id !== null) finishEditor();
    },
    onError: (error, variables) => {
      if (variables.id !== null && variables.generation === formGeneration.current && isProductConflict(error)) setConflict({ id: variables.id });
    },
  });

  const toggleSale = useMutation({
    onMutate: () => sessionAddress.toLowerCase(),
    mutationFn: async ({
      id,
      saleActive,
      version,
    }: {
      id: string;
      saleActive: boolean;
      version?: number;
    }) =>
      requestAsOwner<{ ok: true; product: ProductSummary }>(
        `/api/store/products/${id}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            saleActive,
            ...(version !== undefined ? { expectedUpdatedAt: version } : {}),
          }),
        },
      ),
    onSuccess: async (data, variables, startedAddress) => {
      if (activeAddress.current !== startedAddress) return refreshMountedOwner('products', startedAddress);
      // 編集中の商品の販売の状態を一覧で替えたら、フォームも確定した値に合わせる (フォームに残った古い値を、
      // 次の保存で送り戻さない = 一覧で止めた商品が保存でまた販売中にならない)。
      if (editingIdNow.current === variables.id) {
        baseForm.current = { ...baseForm.current, saleActive: variables.saleActive };
        setProductForm((form) => ({ ...form, saleActive: variables.saleActive }));
        setEditingProductState((state) => (state ? {
          ...state,
          saleActive: variables.saleActive,
          // 版を送らずに切り替えたときは進めない (フォームより新しい変更を、確かめたことにしない)。
          version: variables.version === undefined ? state.version : editingStateOf(data.product).version,
        } : state));
      }
      await productsQuery.refetch();
    },
    onError: (error, variables) => {
      if (editingIdNow.current === variables.id && isProductConflict(error)) setConflict({ id: variables.id });
    },
  });
  // 編集中の商品は、押した時点の版も送る: 別の画面の変更に気づかずに版だけ進めると、次の保存がその変更を古い値で消す。
  // 送るときに読むと、通信が戻るまでに編集をやめた場合に版が抜ける。
  const toggleSaleView = {
    ...toggleSale,
    mutate: ({ id, saleActive }: { id: string; saleActive: boolean }) =>
      toggleSale.mutate({ id, saleActive, version: id === editingId ? editingProductState?.version : undefined }),
  };

  const editProduct = (id: string) => {
    // 編集中の同じ商品なら読み直さない (畳んだフォームを開き直すときに、未保存の入力を保存済みの値で消さない)。
    if (id === editingId) {
      // ほかの商品の読み込みの失敗が残っていたら消す (この商品の保存の結果と並べない)。
      loadProduct.reset();
      setEditorOpen(true);
      setEditorFocus((current) => current + 1);
      return;
    }
    // 別の商品を開くとフォームが入れ替わる。未保存の入力 (新しい商品の下書きも) があれば、消す前に確かめる。
    if ((imageBusy || !sameForm(productForm, baseForm.current)) && !window.confirm(t('discardEditsConfirm'))) return;
    // 前の保存の結果を、これから出る読み込みの結果と並べない。
    setProductSaved(false);
    loadProduct.mutate(id);
  };

  // 編集中の (か、いま読み込んだ) 商品の切り替えを版の違いで断られた知らせを消す。ほかの理由の失敗の案内 (USDC の受取先など) は残す。
  const clearToggleConflict = (loadedId?: string) => {
    const id = toggleSale.variables?.id;
    if (isProductConflict(toggleSale.error) && (id === editingIdNow.current || id === loadedId)) toggleSale.reset();
  };
  const productChanged = conflict !== null && conflict.id === editingId;
  const reloadEditing = () => {
    if (editingId === null) return;
    setProductSaved(false);
    reloading.current = true;
    loadProduct.mutate(editingId, { onSettled: () => { reloading.current = false; } });
    void productsQuery.refetch();
  };

  const cancelEdit = () => {
    clearToggleConflict();
    reloading.current = false;
    setLicenseValidationError(false);
    setEditorOpen(false);
    replaceForm(null, emptyForm, null);
    loadGeneration.current += 1;
    loadProduct.reset();
    saveProduct.reset();
    setConflict(null);
  };

  const canChangeUsdc =
    editingId === null ||
    (editingProductState?.saleActive === false && productForm.saleActive);

  if (productsQuery.isPending || sellerQuery.isPending) {
    return <p className="mt-5 text-sm text-slate-500">{t('loading')}</p>;
  }

  if (productsQuery.isError || sellerQuery.isError) {
    return (
      <div className="mt-5 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
        <p>{t('loadError')}</p>
        <button
          type="button"
          onClick={() => {
            void productsQuery.refetch();
            void sellerQuery.refetch();
          }}
          className="mt-2 font-semibold underline hover:text-red-900"
        >
          {t('retry')}
        </button>
      </div>
    );
  }

  // 3 つの表示部品には値と mutation を渡すだけにし、下書き・本文・送信処理はこの component に集める。
  // sessionAddress key の remount で私的な値がまとめて破棄される境界を、部品分割で崩さないため。
  return (
    <div className="mt-6 space-y-6">
      <SellerDisclosureSection
        seller={seller}
        sellerForm={sellerForm}
        sellerSaved={sellerSaved}
        isLicense={isLicense}
        updateSeller={updateSeller}
        saveSeller={saveSeller}
      />
      <ProductListSection
        products={products}
        maxProducts={maxProducts}
        atLimit={atLimit}
        editingId={editingId}
        sellerComplete={sellerComplete}
        handle={handle}
        origin={origin}
        locale={locale}
        toggleSale={toggleSaleView}
        hideToggleError={productChanged && toggleSale.variables?.id === editingId && isProductConflict(toggleSale.error)}
        loadProduct={loadProduct}
        onEdit={editProduct}
        saving={saveProduct.isPending}
        productsQuery={productsQuery}
      />
      <ProductEditorSection
        wallet={sessionAddress}
        productForm={productForm}
        editingId={editingId}
        editingProductState={editingProductState}
        isLicense={isLicense}
        licenseReadOnly={licenseReadOnly}
        deliveryFormat={deliveryFormat}
        handle={handle}
        locale={locale}
        sellerComplete={sellerComplete}
        canChangeUsdc={canChangeUsdc}
        atLimit={atLimit}
        licenseValidationError={licenseValidationError}
        productSaved={productSaved}
        updateProduct={updateProduct}
        cancelEdit={cancelEdit}
        saveProduct={saveProduct}
        loadProduct={loadProduct}
        conflict={productChanged ? conflict : null}
        onReload={reloadEditing}
        saleTogglePending={toggleSale.isPending}
        listingAssistant={sellerQuery.data?.listingAssistant === true}
        imageUpload={sellerQuery.data?.imageUpload === true}
        formSession={formSession}
        imageBusy={imageBusy}
        setImageBusy={setImageBusy}
        open={editorOpen}
        onOpenChange={setEditorOpen}
        focusRequest={editorFocus}
        onSubmit={(event) => {
          event.preventDefault();
          // ほかの商品を読み込んでいる間は保存しない (読み込みが先に終わると、遅れて届いた保存の成功が
          // 後から開いた商品のフォームを空に戻す)。ボタンも同じ条件で止めている (Enter での送信もここで止める)。
          if (loadProduct.isPending) return;
          // 一覧で販売を切り替えている途中は保存しない (ボタンも止めている・ProductEditorSection の saleTogglePending)。
          // 切り替えは一覧で 1 つずつにしてあるので、isPending が途中の切り替えを表す (ProductListSection)。
          if (toggleSale.isPending) return;
          if (isLicense && !validLicenseForm(productForm, productForm.priceJpyc)) {
            setLicenseValidationError(true);
            return;
          }
          saveProduct.mutate({ id: editingId, form: productForm, version: editingProductState?.version, generation: formGeneration.current });
        }}
      />
    </div>
  );
}
