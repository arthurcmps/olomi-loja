// Operações transacionais de reserva e liquidação de pedidos.
// Dependências injetadas para permitir testes reais com o emulador Firestore.

function aggregateOrderItems(items) {
    const quantities = new Map();

    if (!Array.isArray(items) || items.length === 0) {
        throw new Error("INVALID_ORDER_ITEMS");
    }

    for (const item of items) {
        const id = String(item?.id || "").trim();
        const qty = Number(item?.qty || 0);

        if (
            !id ||
            !Number.isInteger(qty) ||
            qty <= 0
        ) {
            throw new Error("INVALID_ORDER_ITEMS");
        }

        quantities.set(
            id,
            (quantities.get(id) || 0) + qty
        );
    }

    return Array.from(
        quantities,
        ([id, qty]) => ({ id, qty })
    );
}

function createOrderReservationService({
    getFirestore,
    Timestamp,
    FieldValue,
}) {
    if (
        typeof getFirestore !== "function" ||
        !Timestamp ||
        !FieldValue
    ) {
        throw new TypeError("Firestore dependencies are required.");
    }

    function releaseOrderReservation(
        orderId,
        reason = "payment_not_completed",
        paymentStatus = null,
        orderStatus = null,
        expectedPaymentId = null
    ) {
        const db = getFirestore();
        const orderRef = db.collection("orders").doc(orderId);
        const expectedId = String(expectedPaymentId ?? "").trim();

        return db.runTransaction(async (transaction) => {
            const orderDoc = await transaction.get(orderRef);

            if (!orderDoc.exists) {
                return { released: false, reason: "order_not_found" };
            }

            const order = orderDoc.data();

            if (order.reservation?.status !== "active") {
                return { released: false, reason: "reservation_not_active" };
            }

            // Só pedidos ainda pendentes podem liberar uma reserva.
            if (order.status !== "pending") {
                return { released: false, reason: "order_not_pending" };
            }

            const existingPaymentId = String(order.paymentId ?? "").trim();

            // Uma ausência na busca do Mercado Pago nunca invalida um
            // paymentId já associado por webhook ou pelo checkout.
            if (reason === "payment_not_found_after_grace_period") {
                if (existingPaymentId) {
                    return {
                        released: false,
                        reason: "payment_id_already_associated",
                    };
                }

                if (["pending", "in_process", "authorized", "approved"]
                    .includes(String(order.paymentStatus || "").toLowerCase())) {
                    return {
                        released: false,
                        reason: "payment_status_not_absent",
                    };
                }
            } else {
                // Para rejeição/cancelamento, exige o ID confirmado pela
                // API do Mercado Pago e compara dentro da transação.
                if (!expectedId) {
                    return {
                        released: false,
                        reason: "expected_payment_id_required",
                    };
                }

                if (existingPaymentId && existingPaymentId !== expectedId) {
                    transaction.update(orderRef, {
                        status: "payment_review_required",
                        paymentReviewReason: "different_payment_id",
                        paymentReviewAt: Timestamp.now(),
                        receivedPaymentId: expectedId,
                        receivedPaymentStatus: String(paymentStatus || "").toLowerCase(),
                        "reservation.status": "review_required",
                        "reservation.reviewReason": "different_payment_id",
                        "reservation.reviewAt": Timestamp.now(),
                    });

                    return {
                        released: false,
                        reason: "different_payment_id",
                    };
                }
            }

            const items = aggregateOrderItems(order.items);
            const productRefs = items.map((item) =>
                db.collection("products").doc(item.id)
            );
            const productDocs = productRefs.length
                ? await transaction.getAll(...productRefs)
                : [];

            const couponCode = String(order.cupomUsado || "").trim().toUpperCase();
            const couponRef = couponCode
                ? db.collection("coupons").doc(couponCode)
                : null;
            const couponDoc = couponRef
                ? await transaction.get(couponRef)
                : null;

            for (let i = 0; i < productDocs.length; i++) {
                const productDoc = productDocs[i];
                const reservedStock = Number(productDoc.data()?.reservedStock || 0);

                if (!productDoc.exists || !Number.isFinite(reservedStock) ||
                    reservedStock < items[i].qty) {
                    transaction.update(orderRef, {
                        status: "payment_review_required",
                        paymentReviewReason: "reserved_stock_inconsistent",
                        paymentReviewAt: Timestamp.now(),
                        "reservation.status": "review_required",
                        "reservation.reviewReason": "reserved_stock_inconsistent",
                        "reservation.reviewAt": Timestamp.now(),
                    });

                    return { released: false, reason: "reserved_stock_inconsistent" };
                }
            }

            if (couponRef && (
                !couponDoc?.exists ||
                !Number.isFinite(Number(couponDoc.data()?.reservado || 0)) ||
                Number(couponDoc.data()?.reservado || 0) < 1
            )) {
                transaction.update(orderRef, {
                    status: "payment_review_required",
                    paymentReviewReason: "reserved_coupon_inconsistent",
                    paymentReviewAt: Timestamp.now(),
                    "reservation.status": "review_required",
                    "reservation.reviewReason": "reserved_coupon_inconsistent",
                    "reservation.reviewAt": Timestamp.now(),
                });

                return { released: false, reason: "reserved_coupon_inconsistent" };
            }

            for (let i = 0; i < productDocs.length; i++) {
                transaction.update(productRefs[i], {
                    reservedStock: FieldValue.increment(-items[i].qty),
                });
            }

            if (couponRef) {
                transaction.update(couponRef, {
                    reservado: FieldValue.increment(-1),
                });
            }

            const orderUpdate = {
                "reservation.status": "released",
                "reservation.releasedAt": Timestamp.now(),
                "reservation.releaseReason": reason,
            };

            if (expectedId && !existingPaymentId) {
                orderUpdate.paymentId = expectedId;
            }
            if (orderStatus) orderUpdate.status = orderStatus;
            if (paymentStatus) orderUpdate.paymentStatus = paymentStatus;

            transaction.update(orderRef, orderUpdate);
            return { released: true, reason };
        });
    }

    function settleApprovedOrder(orderId, paymentInfo) {
    const db = getFirestore();
    const orderRef = db.collection("orders").doc(orderId);

    const incomingPaymentId = String(
        paymentInfo?.id ?? ""
    ).trim();

    if (!incomingPaymentId) {
        return {
            settled: false,
            reason: "invalid_payment_id",
        };
    }

    return db.runTransaction(async (transaction) => {
        const orderDoc = await transaction.get(orderRef);

        if (!orderDoc.exists) {
            return {
                settled: false,
                reason: "order_not_found",
            };
        }

        const order = orderDoc.data();

        const existingPaymentId = String(
            order.paymentId ?? ""
        ).trim();

        const alreadySettled =
            order.status === "paid" &&
            order.reservation?.status === "consumed";

        // Impede que outro pagamento seja associado ao pedido.
        // Esta verificação acontece dentro da transação.
        if (
            existingPaymentId &&
            existingPaymentId !== incomingPaymentId
        ) {
            const updates = {
                receivedPaymentId: incomingPaymentId,
                receivedPaymentStatus: String(
                    paymentInfo.status || ""
                ).toLowerCase(),
                paymentReviewReason: "different_payment_id",
                paymentReviewAt: Timestamp.now(),
            };

            // Nunca altera o estado de um pedido já liquidado.
            if (!alreadySettled) {
                updates.status = "payment_review_required";

                if (order.reservation?.status === "active") {
                    updates["reservation.status"] = "review_required";
                    updates["reservation.reviewReason"] =
                        "different_payment_id";
                    updates["reservation.reviewAt"] = Timestamp.now();
                }
            }

            transaction.update(orderRef, updates);

            return {
                settled: false,
                reason: "different_payment_id",
                alreadySettled,
            };
        }

        // Um pedido já pago sem paymentId não permite
        // confirmar a identidade do pagamento recebido.
        if (alreadySettled && !existingPaymentId) {
            transaction.update(orderRef, {
                receivedPaymentId: incomingPaymentId,
                receivedPaymentStatus: String(
                    paymentInfo.status || ""
                ).toLowerCase(),
                paymentReviewReason:
                    "payment_id_missing_on_settled_order",
                paymentReviewAt: Timestamp.now(),
            });

            return {
                settled: false,
                reason: "payment_id_missing_on_settled_order",
            };
        }

        // Idempotência: o mesmo pagamento não baixa
        // o estoque duas vezes.
        if (alreadySettled) {
            return {
                settled: true,
                alreadySettled: true,
            };
        }

// Pagamento aprovado sem reserva ativa:
// não podemos garantir que ainda exista estoque.

        if (
            order.reservation?.status !== "active" ||
            order.status === "cancelled"
        ) {
            transaction.update(orderRef, {
                status: "payment_review_required",
                paymentStatus: "approved",
                paymentId: String(paymentInfo.id),
                paymentDetail:
                    String(paymentInfo.status_detail || ""),
                paymentReviewReason:
                    "reservation_not_active",
                paymentReviewAt: Timestamp.now(),
            });

            return {
                settled: false,
                reason: "reservation_not_active",
            };
        }

        const items = aggregateOrderItems(order.items);

        const productRefs = items.map((item) =>
            db.collection("products").doc(item.id)
        );

        const productDocs = productRefs.length
            ? await transaction.getAll(...productRefs)
            : [];

        const couponCode = String(
            order.cupomUsado || ""
        ).trim().toUpperCase();

        const couponRef = couponCode
            ? db.collection("coupons").doc(couponCode)
            : null;

        const couponDoc = couponRef
            ? await transaction.get(couponRef)
            : null;

        // Confere estoque físico e reservado.
        for (let i = 0; i < productDocs.length; i++) {
            const productDoc = productDocs[i];

            if (!productDoc.exists) {
                transaction.update(orderRef, {
                    status: "payment_review_required",
                    paymentStatus: "approved",
                    paymentId: String(paymentInfo.id),
                    paymentReviewReason:
                        "product_not_found",
                    paymentReviewAt: Timestamp.now(),
                    "reservation.status": "review_required",
                    "reservation.reviewReason": "product_not_found",
                    "reservation.reviewAt": Timestamp.now(),
                });

                return {
                    settled: false,
                    reason: "product_not_found",
                };
            }

            const product = productDoc.data();

            const stock = Number(product.stock || 0);
            const reservedStock = Number(
                product.reservedStock || 0
            );

            if (
                !Number.isFinite(stock) ||
                !Number.isFinite(reservedStock) ||
                stock < items[i].qty ||
                reservedStock < items[i].qty
            ) {
                transaction.update(orderRef, {
                    status: "payment_review_required",
                    paymentStatus: "approved",
                    paymentId: String(paymentInfo.id),
                    paymentReviewReason:
                        "insufficient_inventory",
                    paymentReviewAt: Timestamp.now(),
                    "reservation.status": "review_required",
                    "reservation.reviewReason": "insufficient_inventory",
                    "reservation.reviewAt": Timestamp.now(),
                });

                return {
                    settled: false,
                    reason: "insufficient_inventory",
                };
            }
        }

        // Confere a reserva do cupom.
        const reservedCouponUses = couponRef
            ? Number(couponDoc?.data()?.reservado ?? 0)
            : 0;

        if (
            couponRef &&
            (
                !couponDoc?.exists ||
                !Number.isFinite(reservedCouponUses) ||
                reservedCouponUses < 1
            )
        ) {
            transaction.update(orderRef, {
                status: "payment_review_required",
                paymentStatus: "approved",
                paymentId: String(paymentInfo.id),
                paymentReviewReason:
                    "reserved_coupon_inconsistent",
                paymentReviewAt: Timestamp.now(),
                "reservation.status": "review_required",
                "reservation.reviewReason": "reserved_coupon_inconsistent",
                "reservation.reviewAt": Timestamp.now(),
            });

            return {
                settled: false,
                reason: "reserved_coupon_inconsistent",
            };
        }

        // Baixa estoque físico e remove a reserva.
        for (let i = 0; i < productDocs.length; i++) {
            transaction.update(productRefs[i], {
                stock: FieldValue.increment(-items[i].qty),
                reservedStock: FieldValue.increment(-items[i].qty),
            });
        }

        // Transforma o cupom reservado em uso confirmado.
        if (couponRef) {
            transaction.update(couponRef, {
                reservado: FieldValue.increment(-1),
                usado: FieldValue.increment(1),
            });
        }

        // Confirma o pedido.
        transaction.update(orderRef, {
            status: "paid",
            paymentStatus: "approved",
            paymentId: String(paymentInfo.id),
            paymentDetail:
                String(paymentInfo.status_detail || ""),
            paymentUpdatedAt: Timestamp.now(),
            paidAt: Timestamp.now(),

            "reservation.status": "consumed",
            "reservation.consumedAt": Timestamp.now(),
        });

        return {
            settled: true,
            alreadySettled: false,
        };
    });
}

    return {
        releaseOrderReservation,
        settleApprovedOrder,
    };
}

module.exports = {
    aggregateOrderItems,
    createOrderReservationService,
};
