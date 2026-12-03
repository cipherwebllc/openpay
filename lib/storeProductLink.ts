/** 商品共有・ストアカードと descriptor が使う @handle の購入 deep link。 */
export function storeProductPath(handle: string, productId: string, locale?: string): string {
  return `${locale ? '/' + locale : ''}/@${encodeURIComponent(handle)}?product=${encodeURIComponent(productId)}`;
}

/**
 * 商品を共有するときの文 (X の本文・その他の共有の題)。商品ページ上部の「共有」(HandleShareButton) と
 * 購入画面の中の共有の行 (CreatorStorePurchaseFlow) の 2 か所が同じ文を使う。
 */
export function storeProductShareText(title: string): string {
  return `${title} | OpenPay`;
}
