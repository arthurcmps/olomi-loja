const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const emulatorAvailable = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

let db;
let guardCheckoutAttempt;

if (emulatorAvailable) {
    const { initializeApp, deleteApp } = require("firebase-admin/app");
    const { getFirestore } = require("firebase-admin/firestore");
    const { HttpsError } = require("firebase-functions/v2/https");
    const {
        createCheckoutIdempotencyGuard,
    } = require("../checkout_idempotency");

    const app = initializeApp(
        { projectId: "demo-olomi-rules" },
        `checkout-idempotency-${process.pid}`
    );

    db = getFirestore(app);
    guardCheckoutAttempt = createCheckoutIdempotencyGuard({ HttpsError });

    test.after(async () => {
        await deleteApp(app);
    });
}

function refsFor(userId, attemptId) {
    return {
        attemptRef: db.collection("users").doc(userId)
            .collection("checkoutAttempts").doc(attemptId),
        activeCheckoutRef: db.collection("users").doc(userId)
            .collection("checkoutState").doc("active"),
        orderRef: db.collection("orders").doc(`checkout-${randomUUID()}`),
    };
}

async function createAttempt({ userId, attemptId, fingerprint }) {
    const refs = refsFor(userId, attemptId);

    return db.runTransaction(async (transaction) => {
        const reused = await guardCheckoutAttempt(transaction, {
            attemptRef: refs.attemptRef,
            activeCheckoutRef: refs.activeCheckoutRef,
            attemptFingerprint: fingerprint,
            db,
        });

        if (reused) {
            return reused;
        }

        transaction.create(refs.orderRef, {
            userId,
            status: "pending",
            reservation: { status: "active" },
        });
        transaction.create(refs.attemptRef, {
            orderId: refs.orderRef.id,
            fingerprint,
            status: "creating",
        });
        transaction.set(refs.activeCheckoutRef, {
            orderId: refs.orderRef.id,
            attemptId,
            status: "active",
        });

        return {
            reused: false,
            orderId: refs.orderRef.id,
        };
    });
}

async function seedActiveOrder(userId, orderData) {
    const orderId = `active-${randomUUID()}`;
    const activeRef = db.collection("users").doc(userId)
        .collection("checkoutState").doc("active");

    await db.collection("orders").doc(orderId).set({
        userId,
        status: "pending",
        reservation: { status: "active" },
        ...orderData,
    });
    await activeRef.set({
        orderId,
        attemptId: "previous-attempt",
        status: "active",
    });

    return orderId;
}

test("checkout: mesma chave e fingerprint reutilizam o pedido existente", {
    skip: !emulatorAvailable,
}, async () => {
    const userId = `user-${randomUUID()}`;
    const attemptId = randomUUID();

    const first = await createAttempt({
        userId,
        attemptId,
        fingerprint: "fingerprint-a",
    });
    const second = await createAttempt({
        userId,
        attemptId,
        fingerprint: "fingerprint-a",
    });

    assert.equal(first.reused, false);
    assert.equal(second.reused, true);
    assert.equal(second.orderId, first.orderId);

    const attempts = await db.collection("users").doc(userId)
        .collection("checkoutAttempts").get();
    assert.equal(attempts.size, 1);
});

test("checkout: mesma chave com fingerprint diferente é rejeitada", {
    skip: !emulatorAvailable,
}, async () => {
    const userId = `user-${randomUUID()}`;
    const attemptId = randomUUID();

    const first = await createAttempt({
        userId,
        attemptId,
        fingerprint: "fingerprint-original",
    });

    await assert.rejects(
        createAttempt({
            userId,
            attemptId,
            fingerprint: "fingerprint-alterado",
        }),
        (error) => error.code === "failed-precondition"
    );

    const orders = await db.collection("orders")
        .where("userId", "==", userId)
        .get();
    assert.equal(orders.size, 1);
    assert.equal(orders.docs[0].id, first.orderId);
});

test("checkout: bloqueia nova tentativa enquanto existe reserva ativa", {
    skip: !emulatorAvailable,
}, async () => {
    const userId = `user-${randomUUID()}`;
    await seedActiveOrder(userId, {});

    await assert.rejects(
        createAttempt({
            userId,
            attemptId: randomUUID(),
            fingerprint: "fingerprint-new",
        }),
        (error) => error.code === "aborted"
    );

    const attempts = await db.collection("users").doc(userId)
        .collection("checkoutAttempts").get();
    assert.equal(attempts.size, 0);
});

test("checkout: permite nova tentativa após pedido pago e reserva consumida", {
    skip: !emulatorAvailable,
}, async () => {
    const userId = `user-${randomUUID()}`;
    await seedActiveOrder(userId, {
        status: "paid",
        reservation: { status: "consumed" },
    });

    const result = await createAttempt({
        userId,
        attemptId: randomUUID(),
        fingerprint: "fingerprint-after-paid",
    });

    assert.equal(result.reused, false);
    const attempts = await db.collection("users").doc(userId)
        .collection("checkoutAttempts").get();
    assert.equal(attempts.size, 1);
});

test("checkout: permite nova tentativa após pedido cancelado e reserva liberada", {
    skip: !emulatorAvailable,
}, async () => {
    const userId = `user-${randomUUID()}`;
    await seedActiveOrder(userId, {
        status: "cancelled",
        paymentStatus: "cancelled",
        reservation: { status: "released" },
    });

    const result = await createAttempt({
        userId,
        attemptId: randomUUID(),
        fingerprint: "fingerprint-after-cancel",
    });

    assert.equal(result.reused, false);
});

test("checkout: duas chamadas concorrentes com a mesma chave criam apenas um pedido", {
    skip: !emulatorAvailable,
}, async () => {
    const userId = `user-${randomUUID()}`;
    const attemptId = randomUUID();

    const results = await Promise.all([
        createAttempt({
            userId,
            attemptId,
            fingerprint: "fingerprint-concurrent",
        }),
        createAttempt({
            userId,
            attemptId,
            fingerprint: "fingerprint-concurrent",
        }),
    ]);

    assert.equal(results.filter((result) => result.reused === false).length, 1);
    assert.equal(results.filter((result) => result.reused === true).length, 1);
    assert.equal(results[0].orderId, results[1].orderId);

    const orders = await db.collection("orders")
        .where("userId", "==", userId)
        .get();
    assert.equal(orders.size, 1);
});
