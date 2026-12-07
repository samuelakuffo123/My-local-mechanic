import test from "node:test";
import assert from "node:assert/strict";

process.env.NODE_ENV = "test";
process.env.DATABASE_PATH = ":memory:";
// Never let a developer's local .env SMS credentials reach the test suite.
process.env.SMS_PROVIDER = "console";
process.env.ALLOW_DEV_PAYMENTS = "true";
process.env.PAYMENTS_PROVIDER = "dev";

test("end-to-end P0 job pipeline", async () => {
  const { openDatabase, closeDatabase } = await import("../db.ts");
  const db = await import("../db.ts");
  const auth = await import("../auth.ts");
  const vehicles = await import("../vehicles.ts");
  const providers = await import("../providers.ts");
  const requests = await import("../serviceRequests.ts");
  const estimates = await import("../estimates.ts");
  const payments = await import("../payments.ts");
  const disputes = await import("../disputes.ts");
  const notifications = await import("../notifications.ts");
  const seed = await import("../seed.ts");
  const admin = await import("../admin.ts");

  openDatabase(":memory:");
  void db;

  const adminId = await seed.ensureUser({ phone: "0200000000", name: "Root Admin", role: "admin", password: "admin-password-123" });
  const adminAuth = { userId: adminId, role: "admin" as const, name: "Root Admin" };

  // 1. Driver signs up via OTP (dev code is returned in test env).
  const driverOtp = await auth.requestOtp("0244000001", "127.0.0.1");
  assert.ok(driverOtp.devCode, "dev OTP code is exposed outside production");
  const driverSession = await auth.verifyOtp("0244000001", driverOtp.devCode!, { name: "Ama" });
  const driverAuth = { userId: driverSession.user.id, role: driverSession.user.role, name: driverSession.user.name };
  assert.equal(driverAuth.role, "driver");

  // 2. Driver adds a vehicle.
  const vehicle = await vehicles.createVehicle(driverAuth, { make: "Hyundai", model: "Elantra", year: 2016, plate: "GR-7788-19", isPrimary: true });
  assert.ok(vehicle?.id);

  // 3. Mechanic signs up and applies as a provider.
  const mechOtp = await auth.requestOtp("0244000002", "127.0.0.1");
  const mechSession = await auth.verifyOtp("0244000002", mechOtp.devCode!, { name: "Kofi", role: "mechanic" });
  const mechAuth = { userId: mechSession.user.id, role: mechSession.user.role, name: mechSession.user.name };
  const provider = await providers.applyAsProvider(mechAuth, { businessName: "Kofi Auto", type: "mechanic", region: "Greater Accra", serviceAreas: ["Accra"] });
  await providers.addCredential(provider.id, { documentType: "business_registration", documentRef: "BR-0001" });

  // Verification requires a credential and admin role.
  const verified = await providers.verifyProvider(adminAuth, provider.id, "verify");
  assert.equal(verified.status, "verified");
  await providers.setAvailability(mechAuth, true);

  // 4. Driver requests emergency service; the verified provider is eligible.
  const created = await requests.createRequest(driverAuth, {
    vehicleId: vehicle!.id,
    kind: "emergency",
    problem: "Engine overheats after 10 minutes of driving.",
    region: "Greater Accra",
  });
  assert.ok(created.eligibleProviderIds.includes(provider.id), "eligible provider is offered the job");

  // 5. Provider accepts and drives the lifecycle up to diagnosis.
  const requestId = created.request!.id;
  assert.ok(
    (await notifications.listNotifications(mechAuth.userId)).some(
      (notification) => notification.title === "New service request" && notification.body.includes(created.request!.ref),
    ),
    "eligible providers receive a durable dispatch notification",
  );
  assert.ok((await requests.listRequests(mechAuth)).items.some((request) => request.id === requestId));
  await assert.rejects(
    requests.transition(mechAuth, requestId, "accepted"),
    /accept the request before updating its status/i,
    "providers must use the atomic accept action before transitioning a job",
  );

  const outOfRegion = await requests.createRequest(driverAuth, {
    vehicleId: vehicle!.id,
    kind: "emergency",
    problem: "The vehicle has stopped and will not restart.",
    region: "Ashanti",
  });
  assert.equal(outOfRegion.eligibleProviderIds.length, 0);
  await assert.rejects(
    requests.getRequest(mechAuth, outOfRegion.request!.id),
    /permission/i,
    "providers outside the request region cannot read an unassigned request",
  );
  await assert.rejects(requests.acceptRequest(mechAuth, outOfRegion.request!.id), /permission/i);
  await requests.cancelRequest(driverAuth, outOfRegion.request!.id, "No provider available in this region");

  const scheduledAt = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
  const booking = await requests.createRequest(driverAuth, {
    vehicleId: vehicle!.id,
    kind: "booking",
    problem: "Brake inspection",
    scheduledAt,
    region: "Greater Accra",
  });
  assert.equal(booking.request?.scheduledAt, scheduledAt, "booking time is persisted as structured data");
  assert.ok(
    (await notifications.listNotifications(mechAuth.userId)).some(
      (notification) => notification.body.includes("Preferred appointment:"),
    ),
    "providers are notified of a booking's preferred appointment time",
  );
  await assert.rejects(
    requests.createRequest(driverAuth, {
      vehicleId: vehicle!.id,
      kind: "booking",
      problem: "Routine service",
    }),
    /preferred appointment time/i,
    "bookings cannot be created without a selected appointment time",
  );

  await requests.acceptRequest(mechAuth, requestId);
  await requests.transition(mechAuth, requestId, "enRoute");

  // 5a. The assigned provider can publish a live position that the customer reads.
  const shared = await requests.publishProviderLocation(mechAuth, requestId, { lat: 5.61, lng: -0.2 });
  assert.equal(shared?.providerLocation?.lat, 5.61, "provider latitude is stored on the request");
  assert.equal(shared?.providerLocation?.lng, -0.2, "provider longitude is stored on the request");
  assert.ok(shared?.providerLocation?.updatedAt, "provider location records when it was published");
  const asCustomer = await requests.getRequest(driverAuth, requestId);
  assert.equal(asCustomer?.providerLocation?.lat, 5.61, "the customer sees the assigned provider's position");
  await assert.rejects(
    requests.publishProviderLocation(driverAuth, requestId, { lat: 5.6, lng: -0.19 }),
    /assigned provider/i,
    "a customer cannot publish a provider location",
  );

  await requests.transition(mechAuth, requestId, "arrived");
  await requests.transition(mechAuth, requestId, "diagnosing");
  const atApproval = await requests.transition(mechAuth, requestId, "awaitingApproval");
  assert.equal(atApproval?.status, "awaitingApproval");

  // 6. Estimate cannot start repair until the customer approves.
  const estimate = await estimates.submitEstimate(mechAuth, requestId, {
    items: [
      { kind: "diagnostic", description: "Cooling system diagnosis", unitPriceGhs: 120 },
      { kind: "part", description: "Radiator cap", quantity: 1, unitPriceGhs: 80 },
      { kind: "labour", description: "Flush and refill coolant", unitPriceGhs: 150 },
    ],
  });
  assert.equal(estimate?.totalGhs, 350);
  await assert.rejects(requests.transition(mechAuth, requestId, "repairing"), /approve|approved/i);

  const approved = await estimates.approveEstimate(driverAuth, estimate!.id);
  assert.equal(approved?.status, "approved");
  assert.equal((await requests.getRequestRaw(requestId))?.status, "repairing");

  // 7. Payment opens only after completion and cannot exceed the remaining approved balance.
  await assert.rejects(
    payments.createIntent(driverAuth, { requestId, amountGhs: 1, method: "momo", idempotencyKey: "idem-early" }),
    /completed/i,
  );
  await requests.transition(mechAuth, requestId, "completed");
  await assert.rejects(
    payments.createIntent(driverAuth, { requestId, amountGhs: 900, method: "momo", idempotencyKey: "idem-over" }),
    /exceeds/i,
  );

  const intent = await payments.createIntent(driverAuth, { requestId, amountGhs: 200, method: "momo", idempotencyKey: "idem-1" });
  assert.equal(intent.payment?.status, "pending");
  await assert.rejects(
    payments.requestRefund(driverAuth, intent.payment!.id, 1, "Refund before settlement"),
    /settled/i,
    "an unsettled payment cannot be refunded",
  );
  // Idempotent replay returns the same payment.
  const replay = await payments.createIntent(driverAuth, { requestId, amountGhs: 200, method: "momo", idempotencyKey: "idem-1" });
  assert.equal(replay.reused, true);
  assert.equal(replay.payment?.id, intent.payment?.id);
  await assert.rejects(
    payments.createIntent(driverAuth, { requestId, amountGhs: 150, method: "momo", idempotencyKey: "idem-1" }),
    /different payment/i,
  );
  await assert.rejects(
    payments.createIntent(driverAuth, { requestId, amountGhs: 200, method: "momo", idempotencyKey: "idem-over-remaining" }),
    /remaining approved balance/i,
  );
  const failedIntent = await payments.createIntent(driverAuth, { requestId, amountGhs: 150, method: "momo", idempotencyKey: "idem-2" });
  assert.equal(failedIntent.payment?.status, "pending");
  await payments.handleWebhook(
    "dev",
    JSON.stringify({ providerRef: failedIntent.payment?.providerRef, status: "failed" }),
    "dev-signature",
  );
  assert.equal((await payments.getPaymentRaw(failedIntent.payment!.id))?.status, "failed");
  const secondIntent = await payments.createIntent(driverAuth, { requestId, amountGhs: 150, method: "momo", idempotencyKey: "idem-3" });
  const paid = await payments.confirmDevPayment(driverAuth, intent.payment!.id);
  assert.equal(paid?.status, "paid");
  const secondPaid = await payments.confirmDevPayment(driverAuth, secondIntent.payment!.id);
  assert.equal(secondPaid?.status, "paid");
  const firstRefund = await payments.requestRefund(driverAuth, intent.payment!.id, 150, "Partial refund");
  assert.equal(firstRefund.status, "processed");
  const concurrentRefunds = await Promise.allSettled([
    payments.requestRefund(driverAuth, intent.payment!.id, 40, "Concurrent refund A"),
    payments.requestRefund(driverAuth, intent.payment!.id, 40, "Concurrent refund B"),
  ]);
  assert.equal(concurrentRefunds.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(concurrentRefunds.filter((result) => result.status === "rejected").length, 1);
  assert.equal((await payments.getPaymentRaw(intent.payment!.id))?.status, "partially_refunded");

  // 8. Service history links the completed job, approved estimate and payment.
  const history = await requests.serviceHistory(driverAuth, vehicle!.id);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.payment?.status, "paid");
  assert.equal(history[0]!.approvedEstimate?.totalGhs, 350);

  // 9. Dispute + admin resolution.
  const dispute = await disputes.createDispute(driverAuth, requestId, { category: "overcharge", description: "The bill felt higher than agreed." });
  const resolved = await disputes.resolveDispute(adminAuth, dispute!.id, { status: "resolved", resolution: "Reviewed and closed." });
  assert.equal(resolved?.status, "resolved");

  // 10. Admin metrics are live, not fabricated.
  const metrics = await admin.platformMetrics();
  assert.equal(metrics.requests.completed, 1);
  assert.equal(metrics.payments.paidCount, 2);
  assert.equal(metrics.payments.paidValueGhs, 160);

  const declinedRequest = await requests.createRequest(driverAuth, {
    vehicleId: vehicle!.id,
    kind: "emergency",
    problem: "The engine is making a loud knocking sound.",
    region: "Greater Accra",
  });
  const declinedId = declinedRequest.request!.id;
  await requests.declineRequest(mechAuth, declinedId, "Unable to take this job");
  assert.ok(
    !(await requests.listRequests(mechAuth)).items.some((request) => request.id === declinedId),
    "a provider no longer sees a request after declining it",
  );
  assert.ok(
    (await notifications.listNotifications(driverAuth.userId)).some(
      (notification) => notification.title === "Provider unavailable" && notification.body.includes(declinedRequest.request!.ref),
    ),
    "the customer is notified when a provider declines",
  );

  closeDatabase();
});
