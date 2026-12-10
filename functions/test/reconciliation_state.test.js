const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const emulatorAvailable = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

let db;
let Timestamp;
let setNow;
let service;

if (emulatorAvailable) {
    const { initializeApp, deleteApp } = require("firebase-admin/app");
    const firestore = require("firebase-admin/firestore");
    const app = initializeApp(
        { projectId: "demo-olomi-rules" },
        `reconciliation-state-${process.pid}`
    );

    db = firestore.getFirestore(app);
    Timestamp = firestore.Timestamp;

    let currentTime = Date.now();
    setNow = (value) => { currentTime = value; };

    service = firestore.Timestamp
        ? require("../reconciliation_state").createReconciliationStateService({
            getFirestore: () => db,
            Timestamp,
            nowProvider: () => currentTime,
        })
        : null;

    test.after(async () => {
        await deleteApp(app);
    });
}

async function seedOrder({
    expiresAt = Date.now() - 60_000,
    status = "pending",
    reservationStatus = "active",
} = {}) {
    const orderId = `reconcile-${randomUUID()}`;
    await db.collection("orders").doc(orderId).set({
        status,
        paymentStatus: "pending",
        reservation: {
            status: reservationStatus,
            expiresAt: Timestamp.fromMillis(expiresAt),
        },
        reconciliation: {
            notFoundCount: 0,
        },
    });
    return orderId;
}

async function readOrder(orderId) {
    const snapshot = await db.collection("orders").doc(orderId).get();
    return snapshot.data();
}

test("reconciliação: não conta ausência antes da expiração", {
    skip: !emulatorAvailable,
}, async () => {
    const now = Date.now();
    setNow(now);
    const orderId = await seedOrder({ expiresAt: now + 60_000 });

    const result = await service.registerPaymentNotFound(orderId);
    const order = await readOrder(orderId);

    assert.equal(result.shouldRelease, false);
    assert.equal(result.reason, "reservation_not_expired");
    assert.equal(order.reconciliation.notFoundCount, 0);
});

test("reconciliação: cada ausência elegível incrementa o contador", {
    skip: !emulatorAvailable,
}, async () => {
    const now = Date.now();
    setNow(now);
    const orderId = await seedOrder({ expiresAt: now - 60_000 });

    const result = await service.registerPaymentNotFound(orderId);
    const order = await readOrder(orderId);

    assert.equal(result.notFoundCount, 1);
    assert.equal(result.shouldRelease, false);
    assert.equal(order.reconciliation.notFoundCount, 1);
    assert.equal(order.reconciliation.lastNotFoundAt.toMillis(), now);
});

test("reconciliação: respeita intervalo mínimo de quatro minutos", {
    skip: !emulatorAvailable,
}, async () => {
    const now = Date.now();
    const orderId = await seedOrder({ expiresAt: now - 60_000 });

    setNow(now);
    const first = await service.registerPaymentNotFound(orderId);

    setNow(now + 3 * 60 * 1000);
    const tooSoon = await service.registerPaymentNotFound(orderId);

    setNow(now + 4 * 60 * 1000);
    const afterInterval = await service.registerPaymentNotFound(orderId);

    assert.equal(first.notFoundCount, 1);
    assert.equal(tooSoon.notFoundCount, 1);
    assert.equal(afterInterval.notFoundCount, 2);
    assert.equal((await readOrder(orderId)).reconciliation.notFoundCount, 2);
});

test("reconciliação: três ausências não liberam antes da tolerância de 30 minutos", {
    skip: !emulatorAvailable,
}, async () => {
    const now = Date.now();
    const orderId = await seedOrder({ expiresAt: now - 1 });

    setNow(now);
    const first = await service.registerPaymentNotFound(orderId);

    setNow(now + 5 * 60 * 1000);
    const second = await service.registerPaymentNotFound(orderId);

    setNow(now + 10 * 60 * 1000);
    const third = await service.registerPaymentNotFound(orderId);

    assert.equal(first.notFoundCount, 1);
    assert.equal(second.notFoundCount, 2);
    assert.equal(third.notFoundCount, 3);
    assert.equal(third.gracePeriodPassed, false);
    assert.equal(third.shouldRelease, false);
});

test("reconciliação: libera somente após três ausências e 30 minutos", {
    skip: !emulatorAvailable,
}, async () => {
    const now = Date.now();
    const orderId = await seedOrder({ expiresAt: now - 1 });

    setNow(now);
    await service.registerPaymentNotFound(orderId);

    setNow(now + 5 * 60 * 1000);
    await service.registerPaymentNotFound(orderId);

    setNow(now + 10 * 60 * 1000);
    const third = await service.registerPaymentNotFound(orderId);
    assert.equal(third.shouldRelease, false);

    setNow(now + 30 * 60 * 1000);
    const afterGrace = await service.registerPaymentNotFound(orderId);

    assert.equal(afterGrace.notFoundCount, 4);
    assert.equal(afterGrace.gracePeriodPassed, true);
    assert.equal(afterGrace.shouldRelease, true);
});

test("reconciliação: chamadas simultâneas na mesma janela contam uma ausência", {
    skip: !emulatorAvailable,
}, async () => {
    const now = Date.now();
    setNow(now);
    const orderId = await seedOrder({ expiresAt: now - 1 });

    const results = await Promise.all([
        service.registerPaymentNotFound(orderId),
        service.registerPaymentNotFound(orderId),
    ]);

    assert.equal(results.every((result) => result.notFoundCount === 1), true);
    assert.equal((await readOrder(orderId)).reconciliation.notFoundCount, 1);
});

test("reconciliação: não conta ausência para pedido encerrado ou em revisão", {
    skip: !emulatorAvailable,
}, async () => {
    const now = Date.now();
    setNow(now);
    const paidId = await seedOrder({
        expiresAt: now - 1,
        status: "paid",
        reservationStatus: "consumed",
    });
    const reviewId = await seedOrder({
        expiresAt: now - 1,
        status: "payment_review_required",
        reservationStatus: "review_required",
    });

    const paid = await service.registerPaymentNotFound(paidId);
    const review = await service.registerPaymentNotFound(reviewId);

    assert.equal(paid.reason, "reservation_not_active");
    assert.equal(review.reason, "reservation_not_active");
    assert.equal((await readOrder(paidId)).reconciliation.notFoundCount, 0);
    assert.equal((await readOrder(reviewId)).reconciliation.notFoundCount, 0);
});

test("reconciliação: agenda nova tentativa somente para reserva expirada ativa", {
    skip: !emulatorAvailable,
}, async () => {
    const now = Date.now();
    setNow(now);
    const eligibleId = await seedOrder({ expiresAt: now - 1 });
    const notExpiredId = await seedOrder({ expiresAt: now + 60_000 });
    const paidId = await seedOrder({
        expiresAt: now - 1,
        status: "paid",
        reservationStatus: "consumed",
    });

    assert.equal(await service.scheduleNextReconciliationAttempt(eligibleId), true);
    assert.equal(await service.scheduleNextReconciliationAttempt(notExpiredId), false);
    assert.equal(await service.scheduleNextReconciliationAttempt(paidId), false);

    const order = await readOrder(eligibleId);
    assert.equal(
        order.reconciliation.nextAttemptAt.toMillis(),
        now + 5 * 60 * 1000
    );
});
