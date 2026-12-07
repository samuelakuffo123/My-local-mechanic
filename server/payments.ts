import { all, get, run, tx } from "./db.ts";
import { badRequest, conflict, forbidden, notFound } from "./errors.ts";
import { auditFrom, writeAudit } from "./audit.ts";
import { notify } from "./notifications.ts";
import { devPaymentsEnabled } from "./config.ts";
import { addMinutes, newId, nowIso } from "./util.ts";
import { getGateway } from "./paymentGateway.ts";
import { getRequestRaw } from "./serviceRequests.ts";
import type { AuthContext } from "./http.ts";

export type PaymentMethod = "momo" | "cash" | "card";

function hydrate(row: Record<string, unknown> | undefined) {
  if (!row) return null;
  return {
    id: String(row.id),
    requestId: String(row.requestId),
    customerId: String(row.customerId),
    providerId: (row.providerId as string) ?? null,
    amountGhs: Number(row.amountGhs),
    method: row.method as PaymentMethod,
    status: String(row.status),
    providerName: String(row.providerName),
    providerRef: (row.providerRef as string) ?? null,
    createdAt: String(row.createdAt),
    verifiedAt: (row.verifiedAt as string) ?? null,
  };
}

const SELECT = `SELECT id, request_id as "requestId", customer_id as "customerId", provider_id as "providerId",
  amount_ghs as "amountGhs", method, status, provider_name as "providerName", provider_ref as "providerRef",
  created_at as "createdAt", verified_at as "verifiedAt" FROM payments`;

export async function getPaymentRaw(id: string) {
  return hydrate(await get<Record<string, unknown>>(`${SELECT} WHERE id = ?`, [id]));
}

export async function createIntent(
  auth: AuthContext,
  input: { requestId: string; amountGhs: number; method: PaymentMethod; idempotencyKey: string; customerPhone?: string },
) {
  const idempotencyKey = input.idempotencyKey?.trim();
  if (!idempotencyKey) throw badRequest("An idempotency key is required.");
  if (idempotencyKey.length > 128) throw badRequest("The payment key must be 128 characters or fewer.");
  if (!Number.isFinite(input.amountGhs) || input.amountGhs <= 0) throw badRequest("Enter a valid amount.");
  if (!["momo", "cash", "card"].includes(input.method)) throw badRequest("Choose a valid payment method.");
  const amountGhs = Math.round(input.amountGhs * 100) / 100;
  const gateway = getGateway();
  const reservation = await tx(async () => {
    // Reserve the intent before calling the external gateway. Replays use the
    // same payment ID as the gateway reference, so a retry cannot create a
    // second charge with a new reference.
    const existing = await get<Record<string, unknown>>(`${SELECT} WHERE idempotency_key = ? AND customer_id = ?`, [
      idempotencyKey,
      auth.userId,
    ]);
    if (existing) {
      const payment = hydrate(existing);
      if (
        payment?.requestId !== input.requestId ||
        Math.round((payment?.amountGhs ?? 0) * 100) !== Math.round(amountGhs * 100) ||
        payment?.method !== input.method
      ) {
        throw conflict("This payment key was already used for a different payment.");
      }
      return { payment, reused: true, shouldCharge: payment.status === "pending" && !payment.providerRef };
    }

    const request = await getRequestRaw(input.requestId);
    if (!request) throw notFound("Request not found.");
    if (request.customerId !== auth.userId) throw forbidden();
    if (request.status !== "completed") {
      throw conflict("Payment opens once the provider has completed the work.");
    }

    const approved = await get<{ totalGhs: number }>(
      `SELECT total_ghs as "totalGhs" FROM estimates WHERE request_id = ? AND status = 'approved' ORDER BY revision DESC LIMIT 1`,
      [input.requestId],
    );
    if (!approved || Number(approved.totalGhs) <= 0) {
      throw conflict("An approved estimate is required before payment.");
    }
    const committed = await get<{ totalGhs: number }>(
      `SELECT COALESCE(SUM(amount_ghs), 0) as "totalGhs" FROM payments
       WHERE request_id = ? AND status IN ('pending', 'paid', 'partially_refunded')`,
      [input.requestId],
    );
    if (Number(committed?.totalGhs ?? 0) + amountGhs > Number(approved.totalGhs) + 0.01) {
      throw conflict("This amount exceeds the remaining approved balance.");
    }

    const locked = await run(
      "UPDATE service_requests SET version = version + 1, updated_at = ? WHERE id = ? AND status = 'completed' AND version = ?",
      [nowIso(), input.requestId, request.version],
    );
    if (locked.changes === 0) throw conflict("This request has changed. Refresh and try again.");

    const id = newId();
    await run(
      `INSERT INTO payments (id, request_id, customer_id, provider_id, amount_ghs, method, status, provider_name, provider_ref, idempotency_key, created_at, verified_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, ?, ?, NULL)`,
      [
        id,
        input.requestId,
        auth.userId,
        request.providerId,
        amountGhs,
        input.method,
        gateway.name,
        idempotencyKey,
        nowIso(),
      ],
    );
    await writeAudit({ actorId: auth.userId, actorRole: auth.role, action: "payment.intent", entityType: "payment", entityId: id, metadata: { amount: amountGhs, method: input.method } });
    return { payment: await getPaymentRaw(id), reused: false, shouldCharge: true };
  });

  if (!reservation.payment) throw new Error("Payment reservation could not be loaded.");
  if (!reservation.shouldCharge) return { payment: reservation.payment, reused: true };

  const customerPhone = input.customerPhone ?? (await get<{ phone: string }>("SELECT phone FROM users WHERE id = ?", [auth.userId]))?.phone ?? "";
  const charge = await gateway.createCharge({
    amountGhs,
    reference: reservation.payment.id,
    customerPhone,
    method: input.method,
    description: `MechNow ${reservation.payment.requestId}`,
  });
  if (!charge.providerRef) throw conflict("The payment provider did not return a reference. Retry with the same payment key.");

  await tx(async () => {
    const status = charge.status === "failed" ? "failed" : "pending";
    const updated = await run(
      "UPDATE payments SET provider_name = ?, provider_ref = ?, status = ? WHERE id = ? AND status = 'pending' AND provider_ref IS NULL",
      [charge.providerName, charge.providerRef, status, reservation.payment!.id],
    );
    if (updated.changes === 0) {
      const current = await getPaymentRaw(reservation.payment!.id);
      if (!current || current.providerRef !== charge.providerRef) throw conflict("This payment has already changed. Refresh and try again.");
    }
  });
  if (charge.status === "paid") await markPaid(reservation.payment.id, charge.providerRef, auth);

  return {
    payment: await getPaymentRaw(reservation.payment.id),
    reused: reservation.reused,
    devAuthorizationUrl: charge.devAuthorizationUrl,
  };
}

async function markPaid(paymentId: string, providerRef: string, actor: AuthContext | null) {
  const payment = await getPaymentRaw(paymentId);
  if (!payment) throw notFound("Payment not found.");
  if (payment.status === "paid") return payment;
  if (payment.status !== "pending") throw conflict("Only pending payments can be confirmed.");
  if (payment.providerRef && providerRef && payment.providerRef !== providerRef) {
    throw conflict("Payment reference mismatch.");
  }
  const updatedPayment = await tx(async () => {
    const updated = await run(
      "UPDATE payments SET status = 'paid', provider_ref = COALESCE(provider_ref, ?), verified_at = ? WHERE id = ? AND status = 'pending' AND (provider_ref IS NULL OR provider_ref = ?)",
      [providerRef, nowIso(), paymentId, providerRef],
    );
    if (updated.changes === 0) {
      const current = await getPaymentRaw(paymentId);
      if (current?.status === "paid") return current;
      throw conflict("This payment has already changed. Refresh and try again.");
    }
    await run("UPDATE service_requests SET updated_at = ? WHERE id = ?", [nowIso(), payment.requestId]);
    await writeAudit({ actorId: actor?.userId ?? null, actorRole: actor?.role ?? "system", action: "payment.verified", entityType: "payment", entityId: paymentId, metadata: { providerRef } });
    await notify(payment.customerId, "Payment confirmed", `We received GHS ${payment.amountGhs.toFixed(2)} for your service.`);
    const request = await getRequestRaw(payment.requestId);
    if (request?.providerId) {
      const providerUser = await get<{ userId: string }>(`SELECT user_id as "userId" FROM providers WHERE id = ?`, [request.providerId]);
      if (providerUser?.userId) await notify(providerUser.userId, "Payment received", `GHS ${payment.amountGhs.toFixed(2)} for ${request.ref}.`);
    }
    return await getPaymentRaw(paymentId);
  });
  return updatedPayment;
}

async function markFailed(paymentId: string, providerRef: string) {
  const payment = await getPaymentRaw(paymentId);
  if (!payment) throw notFound("Payment not found.");
  if (payment.status !== "pending") return payment;
  if (payment.providerRef && payment.providerRef !== providerRef) {
    throw conflict("Payment reference mismatch.");
  }
  return await tx(async () => {
    const updated = await run(
      "UPDATE payments SET status = 'failed', provider_ref = COALESCE(provider_ref, ?) WHERE id = ? AND status = 'pending' AND (provider_ref IS NULL OR provider_ref = ?)",
      [providerRef, paymentId, providerRef],
    );
    if (updated.changes === 0) {
      const current = await getPaymentRaw(paymentId);
      if (current && current.status !== "pending") return current;
      throw conflict("This payment has already changed. Refresh and try again.");
    }
    await writeAudit({ actorId: null, actorRole: "system", action: "payment.failed", entityType: "payment", entityId: paymentId, metadata: { providerRef } });
    await notify(payment.customerId, "Payment was not completed", "Your payment provider reported that the transaction failed. You can try another payment method.");
    return await getPaymentRaw(paymentId);
  });
}

export async function confirmDevPayment(auth: AuthContext, paymentId: string) {
  if (!devPaymentsEnabled) throw forbidden("Dev payment confirmation is disabled.");
  const payment = await getPaymentRaw(paymentId);
  if (!payment) throw notFound("Payment not found.");
  if (payment.customerId !== auth.userId && auth.role !== "admin") throw forbidden();
  if (payment.providerName !== "dev") throw forbidden("Development confirmation is only available for development payments.");
  return await markPaid(paymentId, payment.providerRef ?? "", auth);
}

export async function handleWebhook(provider: string, rawBody: string, signature: string | undefined) {
  const gateway = getGateway();
  if (gateway.name !== provider) throw notFound("Unknown payment provider.");
  if (!gateway.verifyWebhook(rawBody, signature)) throw forbidden("Invalid webhook signature.");
  const parsed = gateway.parseWebhook(rawBody);
  if (!parsed.providerRef) throw badRequest("Webhook payload missing reference.");
  const payment = await get<{ id: string }>(
    "SELECT id FROM payments WHERE provider_ref = ? OR (provider_ref IS NULL AND id = ? AND provider_name = ?)",
    [parsed.providerRef, parsed.providerRef, provider],
  );
  if (!payment) return { acknowledged: true, matched: false };
  if (parsed.status === "paid") await markPaid(payment.id, parsed.providerRef, null);
  else await markFailed(payment.id, parsed.providerRef);
  return { acknowledged: true, matched: true };
}

export async function getPayment(auth: AuthContext, id: string) {
  const payment = await getPaymentRaw(id);
  if (!payment) throw notFound("Payment not found.");
  if (payment.customerId !== auth.userId && auth.role !== "admin") {
    const provider = await get<{ id: string }>("SELECT id FROM providers WHERE user_id = ?", [auth.userId]);
    if (!provider || payment.providerId !== provider.id) throw forbidden();
  }
  return payment;
}

export async function listPayments(auth: AuthContext, requestId?: string) {
  const clause = requestId ? "WHERE request_id = ?" : "";
  const params = requestId ? [requestId] : [];
  const rows = await all<Record<string, unknown>>(`${SELECT} ${clause} ORDER BY created_at DESC LIMIT 200`, params);
  const provider =
    auth.role === "admin" || auth.role === "driver"
      ? null
      : await get<{ id: string }>("SELECT id FROM providers WHERE user_id = ?", [auth.userId]);
  return rows
    .map(hydrate)
    .filter((payment) => {
      if (!payment) return false;
      if (auth.role === "admin") return true;
      if (payment.customerId === auth.userId) return true;
      // Providers and vendors only see payments for their own jobs.
      return Boolean(provider && payment.providerId === provider.id);
    });
}

export async function requestRefund(auth: AuthContext, paymentId: string, amountGhs: number, reason: string) {
  if (!reason?.trim()) throw badRequest("A reason is required for a refund.");
  if (!Number.isFinite(amountGhs) || amountGhs <= 0) throw badRequest("Enter a valid refund amount.");
  const refundAmount = Math.round(amountGhs * 100) / 100;
  const gateway = getGateway();
  const reservation = await tx(async () => {
    // Lock the payment row so concurrent refund requests reserve against the
    // same settled and pending refund totals.
    await run("UPDATE payments SET status = status WHERE id = ?", [paymentId]);
    const payment = await getPaymentRaw(paymentId);
    if (!payment) throw notFound("Payment not found.");
    if (payment.customerId !== auth.userId && auth.role !== "admin") throw forbidden();
    if (payment.status !== "paid" && payment.status !== "partially_refunded") {
      throw conflict("Only settled payments can be refunded.");
    }
    const providerRef = payment.providerRef;
    if (!providerRef) throw conflict("This payment has no provider reference and cannot be refunded automatically.");
    const pending = await get<{ count: number }>(
      "SELECT COUNT(*) as count FROM refunds WHERE payment_id = ? AND status = 'pending'",
      [paymentId],
    );
    if (Number(pending?.count ?? 0) > 0) {
      throw conflict("A refund is already pending for this payment. Wait for its status before trying again.");
    }
    const refunded = Number(
      (await get<{ total: number }>(
        `SELECT COALESCE(SUM(amount_ghs),0) as "total" FROM refunds WHERE payment_id = ? AND status = 'processed'`,
        [paymentId],
      ))?.total ?? 0,
    );
    if (refundAmount + refunded > payment.amountGhs + 0.01) throw conflict("Refund exceeds the paid amount.");
    const id = newId();
    await run(
      `INSERT INTO refunds (id, payment_id, amount_ghs, reason, status, actor_id, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      [id, paymentId, refundAmount, reason.trim(), auth.userId, nowIso()],
    );
    return { id, payment, providerRef };
  });

  let status: "processed" | "failed" | "pending";
  try {
    const result = await gateway.refund({ providerRef: reservation.providerRef, amountGhs: refundAmount, reason: reason.trim() });
    status = result.status;
  } catch {
    status = "pending";
    console.error("[payments] refund status is uncertain; manual reconciliation is required.", {
      paymentId,
      refundId: reservation.id,
    });
  }
  await tx(async () => {
    await run("UPDATE refunds SET status = ? WHERE id = ? AND status = 'pending'", [status, reservation.id]);
    if (status === "processed") {
      const totalRefunded = Number(
        (await get<{ total: number }>(
          "SELECT COALESCE(SUM(amount_ghs),0) as total FROM refunds WHERE payment_id = ? AND status = 'processed'",
          [paymentId],
        ))?.total ?? 0,
      );
      const nextStatus = totalRefunded >= reservation.payment.amountGhs - 0.01 ? "refunded" : "partially_refunded";
      await run("UPDATE payments SET status = ? WHERE id = ?", [nextStatus, paymentId]);
    }
    await writeAudit({ actorId: auth.userId, actorRole: auth.role, action: "payment.refund", entityType: "payment", entityId: paymentId, metadata: { amountGhs: refundAmount, reason: reason.trim(), status } });
  });
  return { id: reservation.id, paymentId, amountGhs: refundAmount, status };
}

// Used by scheduled jobs/tests: an unpaid intent expires if never verified.
export function pendingExpiryCutoff(minutes = 30) {
  return addMinutes(new Date(), -minutes).toISOString();
}
