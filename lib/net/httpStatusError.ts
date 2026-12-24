/** 状態コードを持つ、API の失敗。 */
export class HttpStatusError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** サインインが切れた、または画面のウォレットとサインイン中の本人が違う (401)。前に取れた内容も、もう出さない。 */
export const isSignedOutError = (error: unknown) => error instanceof HttpStatusError && error.status === 401;

/** useQuery の retry。4xx は同じ要求を送り直しても答えが変わらないか (401・404)、待つよう言われている (429) ので再試行しない。 */
export const retryUnlessRefused = (max: number) => (failures: number, error: unknown) =>
  failures < max && !(error instanceof HttpStatusError && error.status >= 400 && error.status < 500);
