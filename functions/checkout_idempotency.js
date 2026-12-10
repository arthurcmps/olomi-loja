// Checkout idempotency guard. It must run inside the same Firestore
// transaction that creates the order, attempt record and active pointer.
function createCheckoutIdempotencyGuard({ HttpsError }) {
    if (typeof HttpsError !== "function") {
        throw new TypeError("HttpsError constructor is required.");
    }

    return async function guardCheckoutAttempt(
        transaction,
        {
            attemptRef,
            activeCheckoutRef,
            attemptFingerprint,
            db,
        }
    ) {
        const attemptDoc = await transaction.get(attemptRef);

        if (attemptDoc.exists) {
            const previousAttempt = attemptDoc.data();

            if (previousAttempt.fingerprint !== attemptFingerprint) {
                throw new HttpsError(
                    "failed-precondition",
                    "Esta tentativa já está vinculada a outros dados. Consulte Meus Pedidos antes de iniciar outra compra."
                );
            }

            return {
                reused: true,
                orderId: String(previousAttempt.orderId || ""),
            };
        }

        // Um usuário não pode abrir outra cobrança enquanto existir
        // reserva anterior ativa ou em revisão.
        const activeCheckoutDoc = await transaction.get(activeCheckoutRef);

        if (activeCheckoutDoc.exists) {
            const activeOrderId = String(
                activeCheckoutDoc.data()?.orderId || ""
            ).trim();

            if (activeOrderId) {
                const activeOrderRef = db
                    .collection("orders")
                    .doc(activeOrderId);

                const activeOrderDoc = await transaction.get(activeOrderRef);

                if (activeOrderDoc.exists) {
                    const activeOrder = activeOrderDoc.data();

                    const paidAndConsumed =
                        activeOrder.status === "paid" &&
                        activeOrder.reservation?.status === "consumed";

                    const definitivelyClosed =
                        activeOrder.reservation?.status === "released" &&
                        (
                            activeOrder.status === "cancelled" ||
                            ["rejected", "cancelled"].includes(
                                String(activeOrder.paymentStatus || "").toLowerCase()
                            )
                        );

                    if (!paidAndConsumed && !definitivelyClosed) {
                        throw new HttpsError(
                            "aborted",
                            "Já existe uma tentativa de pagamento em andamento para sua conta. Consulte Meus Pedidos antes de tentar novamente."
                        );
                    }
                }
            }
        }

        return null;
    };
}

module.exports = { createCheckoutIdempotencyGuard };
