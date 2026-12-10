const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const emulatorAvailable = Boolean(process.env.FIRESTORE_EMULATOR_HOST);

let db;
let Timestamp;
let reservationService;

if (emulatorAvailable) {
    const { initializeApp, deleteApp } = require("firebase-admin/app");
    const {
        getFirestore,
        Timestamp: firestoreTimestamp,
        FieldValue,
    } = require("firebase-admin/firestore");
    const {
        createOrderReservationService,
    } = require("../order_reservations");

    const app = initializeApp(
        { projectId: "demo-olomi-rules" },
        `reservation-tests-${process.pid}`
    );

    db = getFirestore(app);
    Timestamp = firestoreTimestamp;

    reservationService = createOrderReservationService({
        getFirestore: () => db,
        Timestamp,
        FieldValue,
    });

    test.after(async () => {
        await deleteApp(app);
    });
}

async function seedOrder({
    coupon = true,
    paymentId = "payment-123",
    paymentStatus = "pending",
} = {}) {
    const suffix = randomUUID();
    const orderId = `reservation-${suffix}`;
    const productId = `product-${suffix}`;
    const couponCode = coupon ? `COUPON-${suffix}`.toUpperCase() : null;

    await db.collection("products").doc(productId).set({
        stock: 10,
        reservedStock: 2,
    });

    if (couponCode) {
        await db.collection("coupons").doc(couponCode).set({
            reservado: 1,
            usado: 0,
        });
    }

    await db.collection("orders").doc(orderId).set({
        status: "pending",
        paymentStatus,
        paymentId,
        items: [{ id: productId, qty: 2 }],
        cupomUsado: couponCode,
        total: 100,
        reservation: {
            status: "active",
            expiresAt: Timestamp.fromMillis(Date.now() + 60 * 60 * 1000),
        },
    });

    return { orderId, productId, couponCode };
}

async function readState(ids) {
    const [order, product, coupon] = await Promise.all([
        db.collection("orders").doc(ids.orderId).get(),
        db.collection("products").doc(ids.productId).get(),
        ids.couponCode
            ? db.collection("coupons").doc(ids.couponCode).get()
            : Promise.resolve(null),
    ]);

    return {
        order: order.data(),
        product: product.data(),
        coupon: coupon?.data() || null,
    };
}

test("reserva: liberação devolve estoque reservado e uso do cupom", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();

    const result = await reservationService.releaseOrderReservation(
        ids.orderId,
        "payment_cancelled",
        "cancelled",
        "cancelled",
        "payment-123"
    );

    const state = await readState(ids);

    assert.equal(result.released, true);
    assert.equal(state.product.stock, 10);
    assert.equal(state.product.reservedStock, 0);
    assert.equal(state.coupon.reservado, 0);
    assert.equal(state.coupon.usado, 0);
    assert.equal(state.order.status, "cancelled");
    assert.equal(state.order.paymentStatus, "cancelled");
    assert.equal(state.order.reservation.status, "released");
});

test("reserva: ausência na API não libera pedido que já tem paymentId", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();
    const result = await reservationService.releaseOrderReservation(
        ids.orderId,
        "payment_not_found_after_grace_period",
        "not_found",
        "cancelled"
    );
    const state = await readState(ids);
    assert.equal(result.released, false);
    assert.equal(result.reason, "payment_id_already_associated");
    assert.equal(state.order.reservation.status, "active");
    assert.equal(state.product.reservedStock, 2);
    assert.equal(state.coupon.reservado, 1);
});

test("reserva: pagamento rejeitado com ID diferente exige revisão e preserva estoque", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();
    const result = await reservationService.releaseOrderReservation(
        ids.orderId,
        "payment_rejected",
        "rejected",
        "cancelled",
        "payment-different"
    );
    const state = await readState(ids);
    assert.equal(result.released, false);
    assert.equal(result.reason, "different_payment_id");
    assert.equal(state.order.status, "payment_review_required");
    assert.equal(state.order.reservation.status, "review_required");
    assert.equal(state.product.reservedStock, 2);
    assert.equal(state.coupon.reservado, 1);
});

test("reserva: ausência confirmada libera pedido sem paymentId associado", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder({
        paymentId: null,
        paymentStatus: "creation_unknown",
    });
    const result = await reservationService.releaseOrderReservation(
        ids.orderId,
        "payment_not_found_after_grace_period",
        "not_found",
        "cancelled"
    );
    const state = await readState(ids);
    assert.equal(result.released, true);
    assert.equal(state.order.reservation.status, "released");
    assert.equal(state.product.reservedStock, 0);
    assert.equal(state.coupon.reservado, 0);
});

test("reserva: rejeição confirmada associa paymentId antes de liberar", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder({ paymentId: null, paymentStatus: "creating" });
    const result = await reservationService.releaseOrderReservation(
        ids.orderId,
        "payment_rejected",
        "rejected",
        "cancelled",
        "payment-verified"
    );
    const state = await readState(ids);
    assert.equal(result.released, true);
    assert.equal(state.order.paymentId, "payment-verified");
    assert.equal(state.order.paymentStatus, "rejected");
    assert.equal(state.order.reservation.status, "released");
});

test("reserva: segunda liberação não altera os contadores novamente", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();

    const first = await reservationService.releaseOrderReservation(
        ids.orderId,
        "payment_cancelled",
        "cancelled",
        "cancelled",
        "payment-123"
    );
    const second = await reservationService.releaseOrderReservation(
        ids.orderId,
        "payment_cancelled",
        "cancelled",
        "cancelled",
        "payment-123"
    );

    const state = await readState(ids);

    assert.equal(first.released, true);
    assert.equal(second.released, false);
    assert.equal(second.reason, "reservation_not_active");
    assert.equal(state.product.reservedStock, 0);
    assert.equal(state.coupon.reservado, 0);
});

test("pagamento: aprovação consome estoque e converte reserva do cupom em uso", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();

    const result = await reservationService.settleApprovedOrder(
        ids.orderId,
        { id: "payment-123", status: "approved", status_detail: "accredited" }
    );

    const state = await readState(ids);

    assert.equal(result.settled, true);
    assert.equal(state.product.stock, 8);
    assert.equal(state.product.reservedStock, 0);
    assert.equal(state.coupon.reservado, 0);
    assert.equal(state.coupon.usado, 1);
    assert.equal(state.order.status, "paid");
    assert.equal(state.order.paymentStatus, "approved");
    assert.equal(state.order.paymentId, "payment-123");
    assert.equal(state.order.reservation.status, "consumed");
});

test("pagamento: webhook repetido com o mesmo ID não baixa estoque duas vezes", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();

    const first = await reservationService.settleApprovedOrder(
        ids.orderId,
        { id: "payment-123", status: "approved" }
    );
    const second = await reservationService.settleApprovedOrder(
        ids.orderId,
        { id: "payment-123", status: "approved" }
    );

    const state = await readState(ids);

    assert.equal(first.settled, true);
    assert.equal(second.settled, true);
    assert.equal(second.alreadySettled, true);
    assert.equal(state.product.stock, 8);
    assert.equal(state.product.reservedStock, 0);
    assert.equal(state.coupon.usado, 1);
});

test("pagamento: duas confirmações simultâneas consomem a reserva uma única vez", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();

    const results = await Promise.all([
        reservationService.settleApprovedOrder(
            ids.orderId,
            { id: "payment-123", status: "approved" }
        ),
        reservationService.settleApprovedOrder(
            ids.orderId,
            { id: "payment-123", status: "approved" }
        ),
    ]);

    const state = await readState(ids);

    assert.equal(results.every((result) => result.settled), true);
    assert.equal(state.product.stock, 8);
    assert.equal(state.product.reservedStock, 0);
    assert.equal(state.coupon.reservado, 0);
    assert.equal(state.coupon.usado, 1);
});

test("pagamento: ID diferente é encaminhado para revisão sem consumir estoque", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();

    const result = await reservationService.settleApprovedOrder(
        ids.orderId,
        { id: "payment-different", status: "approved" }
    );

    const state = await readState(ids);

    assert.equal(result.settled, false);
    assert.equal(result.reason, "different_payment_id");
    assert.equal(state.order.status, "payment_review_required");
    assert.equal(state.order.reservation.status, "review_required");
    assert.equal(state.product.stock, 10);
    assert.equal(state.product.reservedStock, 2);
    assert.equal(state.coupon.reservado, 1);
});

test("pagamento: aprovação após liberação exige revisão e não baixa estoque", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder({
        paymentId: null,
        paymentStatus: "creation_unknown",
    });

    await reservationService.releaseOrderReservation(
        ids.orderId,
        "payment_not_found_after_grace_period",
        "not_found",
        "cancelled"
    );

    const result = await reservationService.settleApprovedOrder(
        ids.orderId,
        { id: "payment-123", status: "approved" }
    );

    const state = await readState(ids);

    assert.equal(result.settled, false);
    assert.equal(result.reason, "reservation_not_active");
    assert.equal(state.order.status, "payment_review_required");
    assert.equal(state.product.stock, 10);
    assert.equal(state.product.reservedStock, 0);
    assert.equal(state.coupon.reservado, 0);
});

test("pagamento: inconsistência no contador de estoque bloqueia liquidação", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();

    await db.collection("products").doc(ids.productId).update({
        reservedStock: 0,
    });

    const result = await reservationService.settleApprovedOrder(
        ids.orderId,
        { id: "payment-123", status: "approved" }
    );

    const state = await readState(ids);

    assert.equal(result.settled, false);
    assert.equal(result.reason, "insufficient_inventory");
    assert.equal(state.order.status, "payment_review_required");
    assert.equal(state.order.reservation.status, "review_required");
    assert.equal(state.product.stock, 10);
    assert.equal(state.product.reservedStock, 0);
    assert.equal(state.coupon.reservado, 1);
});

test("pagamento: inconsistência no cupom bloqueia liquidação sem baixar estoque", {
    skip: !emulatorAvailable,
}, async () => {
    const ids = await seedOrder();

    await db.collection("coupons").doc(ids.couponCode).update({
        reservado: 0,
    });

    const result = await reservationService.settleApprovedOrder(
        ids.orderId,
        { id: "payment-123", status: "approved" }
    );

    const state = await readState(ids);

    assert.equal(result.settled, false);
    assert.equal(result.reason, "reserved_coupon_inconsistent");
    assert.equal(state.order.status, "payment_review_required");
    assert.equal(state.product.stock, 10);
    assert.equal(state.product.reservedStock, 2);
    assert.equal(state.coupon.reservado, 0);
    assert.equal(state.coupon.usado, 0);
});
