// Shared by createJpycGate and createDualGate: read a settle reply, and answer when its outcome
// is not known. A 402 tells the buyer to sign another payment, so it is only returned when
// OpenPay clearly refused this one.
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

/** Sends settle once and never throws: no reply or an unreadable body is a result too. */
export async function readSettleReply(send) {
  let status = null;
  try {
    const response = await send();
    status = response.status;
    return { status, body: await response.json() };
  } catch {
    return { status, body: null };
  }
}

/** 'settled' | 'refused' (not charged) | 'pending' | 'unknown' (may have been charged). */
export function settleOutcome({ status, body }) {
  const reason = body?.errorReason;
  // Submitted but not final. The relay passes the facilitator's own judgment through as a 200.
  if (status === 202 || reason === 'pending' || reason === 'settlement_pending') return 'pending';
  if (status === 200 && body?.success === true) return 'settled';
  if (status === 200 && body?.success === false) return 'refused';
  return status >= 400 && status < 500 ? 'refused' : 'unknown';
}

/** The answer for 'pending' and 'unknown': no payment terms, and what is known about the payment. */
export function unresolvedSettlement(outcome, body, network) {
  const transaction = body?.transaction;
  return new Response(
    JSON.stringify({
      x402Version: 1,
      error: `settlement_${outcome}`,
      message:
        'This payment may already have been settled. Do not sign a new payment for this resource ' +
        'before you check it on chain or with the seller.',
      settlement: {
        status: outcome,
        network,
        transaction:
          typeof transaction === 'string' && TX_HASH.test(transaction) ? transaction : null,
      },
    }),
    { status: 503, headers: { 'content-type': 'application/json' } },
  );
}
