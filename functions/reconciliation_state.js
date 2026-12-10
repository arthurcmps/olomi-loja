// Estado e agendamento da reconciliação de pagamentos.
// O relógio é injetável para testar a janela de tolerância sem espera real.

function createReconciliationStateService({
    getFirestore,
    Timestamp,
    nowProvider = () => Date.now(),
}) {
    if (
        typeof getFirestore !== "function" ||
        !Timestamp ||
        typeof nowProvider !== "function"
    ) {
        throw new TypeError("Reconciliation state dependencies are required.");
    }

    async function registerPaymentNotFound(orderId) {
        const db = getFirestore();
        const orderRef = db.collection("orders").doc(orderId);
        const currentTime = nowProvider();

        const minimumIntervalMs = 4 * 60 * 1000;
        const minimumGraceMs = 30 * 60 * 1000;
        const requiredMisses = 3;

        return db.runTransaction(async (transaction) => {
            const orderDoc = await transaction.get(orderRef);

            if (!orderDoc.exists) {
                return { shouldRelease: false, reason: "order_not_found" };
            }

            const order = orderDoc.data();

            if (
                order.reservation?.status !== "active" ||
                order.status !== "pending"
            ) {
                return {
                    shouldRelease: false,
                    reason: "reservation_not_active",
                };
            }

            const expiresAt =
                order.reservation?.expiresAt?.toMillis?.();

            if (!expiresAt || currentTime < expiresAt) {
                return {
                    shouldRelease: false,
                    reason: "reservation_not_expired",
                };
            }

            const reconciliation = order.reconciliation || {};
            const lastNotFoundAt =
                reconciliation.lastNotFoundAt?.toMillis?.() || 0;

            let notFoundCount = Number(
                reconciliation.notFoundCount || 0
            );

            // Evita contar repetidamente dentro da mesma janela.
            if (currentTime - lastNotFoundAt >= minimumIntervalMs) {
                notFoundCount += 1;

                transaction.update(orderRef, {
                    "reconciliation.notFoundCount": notFoundCount,
                    "reconciliation.lastNotFoundAt":
                        Timestamp.fromMillis(currentTime),
                    "reconciliation.lastAttemptAt":
                        Timestamp.fromMillis(currentTime),
                });
            }

            const gracePeriodPassed =
                currentTime - expiresAt >= minimumGraceMs;

            return {
                shouldRelease:
                    notFoundCount >= requiredMisses &&
                    gracePeriodPassed,
                notFoundCount,
                gracePeriodPassed,
            };
        });
    }

    async function scheduleNextReconciliationAttempt(orderId) {
        const db = getFirestore();
        const orderRef = db.collection("orders").doc(orderId);
        const currentTime = nowProvider();

        const nextAttemptAt = Timestamp.fromMillis(
            currentTime + 5 * 60 * 1000
        );

        return db.runTransaction(async (transaction) => {
            const orderDoc = await transaction.get(orderRef);

            if (!orderDoc.exists) {
                return false;
            }

            const order = orderDoc.data();
            const expiresAt =
                order.reservation?.expiresAt?.toMillis?.();

            if (
                order.reservation?.status !== "active" ||
                order.status !== "pending" ||
                !expiresAt ||
                currentTime < expiresAt
            ) {
                return false;
            }

            transaction.update(orderRef, {
                "reconciliation.nextAttemptAt": nextAttemptAt,
                "reconciliation.lastAttemptAt":
                    Timestamp.fromMillis(currentTime),
            });

            return true;
        });
    }

    return {
        registerPaymentNotFound,
        scheduleNextReconciliationAttempt,
    };
}

module.exports = { createReconciliationStateService };
