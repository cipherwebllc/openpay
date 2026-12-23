import { NextResponse } from 'next/server';
import { rejectCrossOriginWrite } from '@/lib/net/crossOriginWrite';
import { env } from '@/lib/env';
import { licenseVisible, licenseSellerAllowed } from '@/lib/license/config';
import { withSellerRole } from '@/lib/license/sellerRole';
import { readJsonBodyCapped } from '@/lib/httpBodyCap';
import {
  getHostedContent,
  getHostedProduct,
  getHostedProductUpdateSnapshot,
  isHostedLabel,
  parseHostedInput,
  replaceHostedSellerProduct,
  sellerDisclosureComplete,
  type HostedContent,
  type HostedProduct,
  type HostedProductUpdateSnapshot,
  type ReplaceHostedSellerProductResult,
} from '@/lib/x402/hostedStore';
import {
  hasOnlyKeys,
  objectValue,
  requireStoreSeller,
  STORE_BODY_MAX_BYTES,
  storePrivateJson,
} from '@/app/api/store/_shared';
import { listHandlesForOwner } from '@/lib/handleStore';
import { touchStoreIndex } from '@/lib/x402/storeIndex';
import { checkStoreUsdcPayToReachability } from '@/lib/x402/storeUsdcReachability';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

const PRODUCT_PATCH_KEYS = new Set([
  'productKind',
  'license',
  'payTo',
  'title',
  'desc',
  'emoji',
  'imageUrl',
  'deliveryUrl',
  'galleryUrls',
  'details',
  'specs',
  'demoUrl',
  'usage',
  'priceJpyc',
  'contentKind',
  'label',
  'category',
  'tags',
  'handle',
  'featured',
  'usdcEnabled',
  'content',
  'saleActive',
  // 商品の欄ではなく、編集を始めたときの版 (下の product_changed の照合だけに使う)。
  'expectedUpdatedAt',
]);

function notFound(): NextResponse {
  return storePrivateJson({ ok: false, error: 'not_found' }, 404);
}

async function usdcPayToAllowsSale(payTo: string): Promise<NextResponse | null> {
  const reachable = await checkStoreUsdcPayToReachability(payTo);
  if (reachable.ok) return null;
  return reachable.reason === 'contract_wallet'
    ? storePrivateJson(
        { ok: false, error: 'usdc_pay_to_contract_wallet' },
        409,
      )
    : storePrivateJson(
        { ok: false, error: 'payment_facility_unavailable' },
        503,
      );
}

function updateError(
  result: Extract<ReplaceHostedSellerProductResult, { ok: false }>,
) {
  switch (result.reason) {
    case 'not_found':
      return notFound();
    case 'forbidden':
      return storePrivateJson({ ok: false, error: 'forbidden' }, 403);
    case 'conflict':
      return storePrivateJson({ ok: false, error: 'edit_conflict' }, 409);
    case 'corrupt':
    case 'storage':
    default:
      return storePrivateJson(
        { ok: false, error: 'storage_unavailable' },
        503,
      );
  }
}

async function ownedProduct(
  id: string,
  owner: string,
): Promise<
  | { ok: true; product: HostedProduct }
  | { ok: false; response: NextResponse }
> {
  const product = await getHostedProduct(id);
  if (product === 'storage') {
    return {
      ok: false,
      response: storePrivateJson(
        { ok: false, error: 'storage_unavailable' },
        503,
      ),
    };
  }
  if (!product || !licenseVisible(product)) return { ok: false, response: notFound() };
  if (product.owner.toLowerCase() !== owner.toLowerCase()) {
    return {
      ok: false,
      response: storePrivateJson({ ok: false, error: 'forbidden' }, 403),
    };
  }
  return { ok: true, product };
}

async function ownedProductSnapshot(
  id: string,
  owner: string,
): Promise<
  | { ok: true; snapshot: HostedProductUpdateSnapshot }
  | { ok: false; response: NextResponse }
> {
  const snapshot = await getHostedProductUpdateSnapshot(id);
  if (snapshot === 'storage') {
    return {
      ok: false,
      response: storePrivateJson(
        { ok: false, error: 'storage_unavailable' },
        503,
      ),
    };
  }
  if (!snapshot || !licenseVisible(snapshot.product)) return { ok: false, response: notFound() };
  if (snapshot.product.owner.toLowerCase() !== owner.toLowerCase()) {
    return {
      ok: false,
      response: storePrivateJson({ ok: false, error: 'forbidden' }, 403),
    };
  }
  return { ok: true, snapshot };
}

async function currentContent(
  product: HostedProduct,
): Promise<
  | { ok: true; content: HostedContent | null }
  | { ok: false; response: NextResponse }
> {
  const content = await getHostedContent(
    product.id,
    product.contentRevision,
  );
  if (content === 'storage' || (content === null && product.contentAvailable)) {
    return {
      ok: false,
      response: storePrivateJson(
        { ok: false, error: 'storage_unavailable' },
        503,
      ),
    };
  }
  return { ok: true, content };
}

export async function GET(
  req: Request,
  { params }: RouteContext,
): Promise<NextResponse> {
  if (!env.enableCreatorStore) return notFound();
  const auth = await requireStoreSeller(req, 'product-read');
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const owned = await ownedProduct(id, auth.address);
  if (!owned.ok) return owned.response;
  const content = await currentContent(owned.product);
  if (!content.ok) return content.response;
  return storePrivateJson({
    ok: true,
    product: withSellerRole(owned.product),
    content: content.content,
  });
}

export async function PATCH(
  req: Request,
  { params }: RouteContext,
): Promise<NextResponse> {
  if (!env.enableCreatorStore) return notFound();
  const csrf = rejectCrossOriginWrite(req, { json: true });
  if (csrf) return csrf;
  const auth = await requireStoreSeller(req, 'products-write');
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const owned = await ownedProductSnapshot(id, auth.address);
  if (!owned.ok) return owned.response;
  const product = owned.snapshot.product;

  const body = await readJsonBodyCapped(req, STORE_BODY_MAX_BYTES);
  if (!body.ok) {
    return storePrivateJson(
      {
        ok: false,
        error:
          body.reason === 'too_large' ? 'payload_too_large' : 'invalid_json',
      },
      body.reason === 'too_large' ? 413 : 400,
    );
  }
  const raw = objectValue(body.value);
  // 変える欄の名前 (版は欄ではないので数えない: 販売だけの切り替えの判定と、空の更新の拒否)。
  const changedKeys = raw
    ? Object.keys(raw).filter((key) => key !== 'expectedUpdatedAt')
    : [];
  if (!raw || changedKeys.length === 0) {
    return storePrivateJson({ ok: false, error: 'invalid_body' }, 400);
  }
  if (!hasOnlyKeys(raw, PRODUCT_PATCH_KEYS)) {
    return storePrivateJson({ ok: false, error: 'invalid_body' }, 400);
  }
  if (
    raw.expectedUpdatedAt !== undefined &&
    !Number.isSafeInteger(raw.expectedUpdatedAt)
  ) {
    return storePrivateJson({ ok: false, error: 'invalid_body' }, 400);
  }
  // 編集を始めた後に別のタブ・端末で変わった商品へ、古い全欄を書き戻さない (止めた販売の再開を含む)。版の無い要求は今までどおり。
  // この照合から保存までの間の変更は、同じ snapshot を使う replaceHostedSellerProduct の CAS が止める。
  if (
    raw.expectedUpdatedAt !== undefined &&
    raw.expectedUpdatedAt !== (product.updatedAt ?? product.createdAt)
  ) {
    return storePrivateJson({ ok: false, error: 'product_changed' }, 409);
  }
  if (
    raw.saleActive !== undefined &&
    typeof raw.saleActive !== 'boolean'
  ) {
    return storePrivateJson(
      { ok: false, error: 'invalid_sale_active' },
      400,
    );
  }
  if (
    raw.usdcEnabled !== undefined &&
    typeof raw.usdcEnabled !== 'boolean'
  ) {
    return storePrivateJson(
      { ok: false, error: 'invalid_usdc_enabled' },
      400,
    );
  }
  if (raw.payTo !== undefined && typeof raw.payTo !== 'string') {
    return storePrivateJson(
      { ok: false, error: 'invalid_product', detail: 'invalid payTo' },
      400,
    );
  }
  if (raw.label !== undefined && !isHostedLabel(raw.label)) {
    return storePrivateJson(
      { ok: false, error: 'invalid_product', detail: 'invalid label' },
      400,
    );
  }

  if (raw.productKind !== undefined && raw.productKind !== product.productKind) return storePrivateJson({ ok: false, error: 'product_kind_immutable' }, 400);
  if (raw.license !== undefined || (product.productKind === 'license' && (raw.usdcEnabled === true || raw.content !== undefined || raw.contentKind !== undefined || raw.priceJpyc !== undefined))) return storePrivateJson({ ok: false, error: 'license_definition_immutable' }, 400);
  // license 商品は専用の利用条件を持つ。更新の parse は license を知らないので、ここで拒否する。
  if (product.productKind === 'license' && raw.usage !== undefined) return storePrivateJson({ ok: false, error: 'invalid_product', detail: 'invalid usage' }, 400);
  if (product.productKind === 'license' && raw.saleActive === true && !licenseSellerAllowed(auth.address)) return storePrivateJson({ ok: false, error: 'forbidden' }, 403);
  if (product.productKind === 'license' && raw.saleActive === true && product.registration?.status !== 'registered') return storePrivateJson({ ok: false, error: 'license_registration_pending' }, 409);

  const saleActiveOnly =
    changedKeys.length === 1 && typeof raw.saleActive === 'boolean';
  if (saleActiveOnly) {
    const nextSaleActive = raw.saleActive === true;
    if (nextSaleActive && !product.contentAvailable) {
      return storePrivateJson(
        { ok: false, error: 'content_unavailable' },
        409,
      );
    }
    if (!product.saleActive && nextSaleActive) {
      const disclosure = await sellerDisclosureComplete(auth.address);
      if (disclosure === 'storage') {
        // 販売者情報 KV の障害を「登録済み」に倒すと法定表示なしの商品が販売開始するため、
        // seller metadata の更新へ偽成功を波及させず fail-closed の 503 にする。
        return storePrivateJson(
          { ok: false, error: 'storage_unavailable' },
          503,
        );
      }
      if (!disclosure) {
        return storePrivateJson(
          { ok: false, error: 'seller_disclosure_required' },
          409,
        );
      }
      if (product.usdcEnabled === true) {
        const unreachable = await usdcPayToAllowsSale(product.payTo);
        if (unreachable) return unreachable;
      }
    }
    const toggled = await replaceHostedSellerProduct({
      snapshot: owned.snapshot,
      owner: auth.address,
      metadata: {
        title: product.title,
        ...(product.details ? { details: product.details } : {}),
        ...(product.specs ? { specs: product.specs } : {}),
        ...(product.demoUrl ? { demoUrl: product.demoUrl } : {}),
        ...(product.usage ? { usage: product.usage } : {}),
        ...(product.desc ? { desc: product.desc } : {}),
        ...(product.emoji ? { emoji: product.emoji } : {}),
        ...(product.deliveryUrl ? { deliveryUrl: product.deliveryUrl } : {}),
        ...(product.imageUrl ? { imageUrl: product.imageUrl } : {}),
        ...(product.galleryUrls
          ? { galleryUrls: product.galleryUrls }
          : {}),
        priceJpyc: product.priceJpyc,
        label: product.label,
        ...(product.category ? { category: product.category } : {}),
        ...(product.tags ? { tags: product.tags } : {}),
        ...(product.handle ? { handle: product.handle } : {}),
        ...(product.featured === true ? { featured: true } : {}),
        ...(product.usdcEnabled === true ? { usdcEnabled: true } : {}),
        saleActive: nextSaleActive,
      },
    });
    if (!toggled.ok) return updateError(toggled);
    // Store 掲載インデックス (P2)。no-throw (掲載遅延のみ・本体へ波及させない)。
    await touchStoreIndex(
      toggled.product.id,
      toggled.product.updatedAt ?? toggled.product.createdAt,
    );
    return storePrivateJson({ ok: true, product: withSellerRole(toggled.product) });
  }

  if (!product.contentAvailable) {
    return storePrivateJson(
      { ok: false, error: 'content_unavailable' },
      409,
    );
  }
  const content = await currentContent(product);
  if (!content.ok) return content.response;
  if (!content.content) {
    return storePrivateJson(
      { ok: false, error: 'storage_unavailable' },
      503,
    );
  }

  const candidateContent =
    raw.content !== undefined ? raw.content : content.content.value;
  const parsed = parseHostedInput({
    owner: auth.address,
    payTo: raw.payTo !== undefined ? raw.payTo : product.payTo,
    title:
      raw.title !== undefined ? raw.title : product.title,
    desc:
      raw.desc === ''
        ? undefined
        : raw.desc !== undefined
          ? raw.desc
          : product.desc,
    emoji: raw.emoji !== undefined ? raw.emoji : product.emoji,
    deliveryUrl: raw.deliveryUrl !== undefined ? raw.deliveryUrl : product.deliveryUrl,
    imageUrl:
      raw.imageUrl !== undefined ? raw.imageUrl : product.imageUrl,
    details: raw.details !== undefined ? raw.details : product.details,
    specs: raw.specs !== undefined ? raw.specs : product.specs,
    demoUrl: raw.demoUrl !== undefined ? raw.demoUrl : product.demoUrl,
    usage: raw.usage !== undefined ? raw.usage : product.usage,
    galleryUrls:
      raw.galleryUrls !== undefined
        ? raw.galleryUrls
        : product.galleryUrls,
    priceJpyc:
      raw.priceJpyc !== undefined
        ? raw.priceJpyc
        : product.priceJpyc,
    contentKind:
      raw.contentKind !== undefined
        ? raw.contentKind
        : product.contentKind,
    label:
      raw.label !== undefined ? raw.label : product.label,
    category:
      raw.category !== undefined ? raw.category : product.category,
    tags: raw.tags !== undefined ? raw.tags : product.tags,
    handle: raw.handle !== undefined ? raw.handle : product.handle,
    featured: raw.featured !== undefined ? raw.featured : product.featured,
    usdcEnabled:
      raw.usdcEnabled !== undefined
        ? raw.usdcEnabled
        : product.usdcEnabled === true,
    content: candidateContent,
  });
  if (!parsed.ok) {
    return storePrivateJson(
      { ok: false, error: 'invalid_product', detail: parsed.error },
      400,
    );
  }
  if (
    raw.payTo !== undefined &&
    parsed.product.payTo.toLowerCase() !== product.payTo.toLowerCase()
  ) {
    return storePrivateJson(
      { ok: false, error: 'pay_to_immutable' },
      400,
    );
  }

  const saleActive =
    typeof raw.saleActive === 'boolean'
      ? raw.saleActive
      : product.saleActive;
  const usdcEnabled = parsed.product.usdcEnabled === true;
  if (
    raw.usdcEnabled === true &&
    product.usdcEnabled !== true &&
    (product.saleActive || !saleActive)
  ) {
    return storePrivateJson(
      { ok: false, error: 'usdc_enable_requires_republish' },
      409,
    );
  }
  if (saleActive && !product.contentAvailable) {
    return storePrivateJson(
      { ok: false, error: 'content_unavailable' },
      409,
    );
  }
  if (!product.saleActive && saleActive) {
    const disclosure = await sellerDisclosureComplete(auth.address);
    if (disclosure === 'storage') {
      // 販売者情報 KV の障害を「登録済み」に倒すと法定表示なしの商品が販売開始するため、
      // seller metadata の更新へ偽成功を波及させず fail-closed の 503 にする。
      return storePrivateJson(
        { ok: false, error: 'storage_unavailable' },
        503,
      );
    }
    if (!disclosure) {
      return storePrivateJson(
        { ok: false, error: 'seller_disclosure_required' },
        409,
      );
    }
    if (usdcEnabled) {
      const unreachable = await usdcPayToAllowsSale(product.payTo);
      if (unreachable) return unreachable;
    }
  }

  const contentChanged =
    parsed.content.kind !== content.content.kind ||
    parsed.content.value !== content.content.value;
  // 掲載先 handle を変更するときのみ所有検証 (POST と同じ fail-closed)。
  if (raw.handle !== undefined && parsed.product.handle) {
    const owned = await listHandlesForOwner(auth.address);
    if (owned === null) {
      return storePrivateJson(
        { ok: false, error: 'storage_unavailable' },
        503,
      );
    }
    if (!owned.includes(parsed.product.handle)) {
      return storePrivateJson(
        { ok: false, error: 'invalid_product', detail: 'handle not owned' },
        400,
      );
    }
  }

  const updated = await replaceHostedSellerProduct({
    snapshot: owned.snapshot,
    owner: auth.address,
    metadata: {
      title: parsed.product.title,
      ...(parsed.product.details ? { details: parsed.product.details } : {}),
      ...(parsed.product.specs ? { specs: parsed.product.specs } : {}),
      ...(parsed.product.demoUrl ? { demoUrl: parsed.product.demoUrl } : {}),
      ...(parsed.product.usage ? { usage: parsed.product.usage } : {}),
      ...(parsed.product.desc ? { desc: parsed.product.desc } : {}),
      ...(parsed.product.emoji ? { emoji: parsed.product.emoji } : {}),
      ...(parsed.product.deliveryUrl ? { deliveryUrl: parsed.product.deliveryUrl } : {}),
      ...(parsed.product.imageUrl
        ? { imageUrl: parsed.product.imageUrl }
        : {}),
      ...(parsed.product.galleryUrls
        ? { galleryUrls: parsed.product.galleryUrls }
        : {}),
      priceJpyc: parsed.product.priceJpyc,
      label: parsed.product.label,
      ...(parsed.product.category
        ? { category: parsed.product.category }
        : {}),
      ...(parsed.product.tags ? { tags: parsed.product.tags } : {}),
      ...(parsed.product.handle ? { handle: parsed.product.handle } : {}),
      ...(parsed.product.featured === true ? { featured: true } : {}),
      ...(usdcEnabled ? { usdcEnabled: true } : {}),
      saleActive,
    },
    ...(contentChanged ? { content: parsed.content } : {}),
  });
  if (!updated.ok) return updateError(updated);
  // Store 掲載インデックス (P2)。no-throw (掲載遅延のみ・本体へ波及させない)。
  await touchStoreIndex(
    updated.product.id,
    updated.product.updatedAt ?? updated.product.createdAt,
  );
  return storePrivateJson({ ok: true, product: withSellerRole(updated.product) });
}
