
const {
    verifyMercadoPagoWebhookSignature,
} = require("./mercadopago_webhook_signature");

function createMercadoPagoWebhookHandler({
    getWebhookSecret,
    getPaymentInfo,
    getFirestore,
    Timestamp,
    logger,
    markPaymentForManualReview,
    settleApprovedOrder,
    releaseOrderReservation,
}) {
    const dependencies = {
        getWebhookSecret,
        getPaymentInfo,
        getFirestore,
        Timestamp,
        logger,
        markPaymentForManualReview,
        settleApprovedOrder,
        releaseOrderReservation,
    };

    for (const [name, dependency] of Object.entries(dependencies)) {
        if (typeof dependency !== "function" &&
            name !== "Timestamp" &&
            name !== "logger") {
            throw new TypeError(
                `Dependência obrigatória ausente: ${name}`
            );
        }
    }

    return async function handleMercadoPagoWebhook(req, res) {
        if (req.method !== "POST") {
            return res.status(405).send("Método não permitido");
        }

        try {
            const notificationType = String(
                req.body?.type ||
                req.query?.type ||
                ""
            );

            if (notificationType !== "payment") {
                return res.status(200).send("Evento ignorado");
            }

            const signatureHeader =
                req.get("x-signature") || "";

            const requestId =
                req.get("x-request-id") || "";

            const dataId = String(
                req.query?.["data.id"] ||
                req.body?.data?.id ||
                ""
            ).trim().toLowerCase();

            const signatureIsValid =
                verifyMercadoPagoWebhookSignature({
                    signatureHeader,
                    requestId,
                    dataId,
                    secret: getWebhookSecret(),
                });

            if (!signatureIsValid) {
                logger.warn(
                    "Webhook recebido com assinatura inválida ou incompleta."
                );

                return res.status(401).send("Assinatura inválida");
            }

            const paymentInfo = await getPaymentInfo(dataId);

            const orderId = String(
                paymentInfo.external_reference || ""
            ).trim();

            if (!orderId) {
                logger.error(
                    "Pagamento sem external_reference.",
                    { paymentId: paymentInfo.id }
                );

                return res.status(200).send(
                    "Pagamento sem pedido associado"
                );
            }

            const db = getFirestore();

            const orderRef = db
                .collection("orders")
                .doc(orderId);

            const orderDoc = await orderRef.get();

            if (!orderDoc.exists) {
                logger.error(
                    "Pedido associado ao pagamento não encontrado.",
                    { orderId, paymentId: paymentInfo.id }
                );

                return res.status(500).send(
                    "Pedido não encontrado"
                );
            }

            const order = orderDoc.data();

            const paymentAmount = Number(
                paymentInfo.transaction_amount
            );

            const orderAmount = Number(order.total);

            const paymentCurrency = String(
                paymentInfo.currency_id || ""
            ).toUpperCase();

            if (
                !Number.isFinite(paymentAmount) ||
                !Number.isFinite(orderAmount) ||
                Math.abs(paymentAmount - orderAmount) > 0.01 ||
                paymentCurrency !== "BRL"
            ) {
                await markPaymentForManualReview(
                    orderId,
                    "payment_amount_or_currency_mismatch",
                    paymentInfo
                );

                logger.error(
                    "Divergência de valor ou moeda no pagamento.",
                    {
                        orderId,
                        paymentAmount,
                        orderAmount,
                        paymentCurrency,
                    }
                );

                return res.status(200).send(
                    "Pagamento encaminhado para revisão"
                );
            }

            if (
                order.paymentId &&
                String(order.paymentId) !==
                String(paymentInfo.id)
            ) {
                await markPaymentForManualReview(
                    orderId,
                    "different_payment_id",
                    paymentInfo
                );

                logger.error(
                    "Pedido recebeu um pagamento com ID diferente.",
                    {
                        orderId,
                        existingPaymentId: order.paymentId,
                        receivedPaymentId: paymentInfo.id,
                    }
                );

                return res.status(200).send(
                    "Pagamento encaminhado para revisão"
                );
            }

            const paymentStatus = String(
                paymentInfo.status || ""
            ).toLowerCase();

            if (paymentStatus === "approved") {
                const result = await settleApprovedOrder(
                    orderId,
                    paymentInfo
                );

                logger.info(
                    "Resultado da confirmação do pagamento.",
                    {
                        orderId,
                        paymentId: paymentInfo.id,
                        result,
                    }
                );

                return res.status(200).send(
                    "Pagamento processado"
                );
            }

            if (
                paymentStatus === "rejected" ||
                paymentStatus === "cancelled"
            ) {
                const result = await releaseOrderReservation(
                    orderId,
                    `payment_${paymentStatus}`,
                    paymentStatus,
                    "cancelled",
                    paymentInfo.id
                );

                logger.info(
                    "Resultado da liberação da reserva.",
                    {
                        orderId,
                        paymentId: paymentInfo.id,
                        result,
                    }
                );

                return res.status(200).send(
                    "Reserva processada"
                );
            }

            if (
                paymentStatus === "refunded" ||
                paymentStatus === "charged_back" ||
                paymentStatus === "in_mediation"
            ) {
                await db.runTransaction(async (transaction) => {
                    const currentDoc = await transaction.get(orderRef);

                    if (!currentDoc.exists) {
                        return;
                    }

                    const currentOrder = currentDoc.data();

                    const currentPaymentId = String(
                        currentOrder.paymentId ?? ""
                    ).trim();

                    const incomingPaymentId = String(
                        paymentInfo.id ?? ""
                    ).trim();

                    const updates = {
                        paymentReviewReason: `payment_${paymentStatus}`,
                        paymentReviewAt: Timestamp.now(),
                        receivedPaymentId: incomingPaymentId,
                        receivedPaymentStatus: paymentStatus,
                    };

                    if (
                        currentPaymentId &&
                        currentPaymentId !== incomingPaymentId
                    ) {
                        updates.paymentReviewReason =
                            "different_payment_id";
                    } else {
                        updates.paymentId = incomingPaymentId;
                        updates.paymentStatus = paymentStatus;
                    }

                    if (
                        currentOrder.reservation?.status === "active" &&
                        currentOrder.status !== "paid"
                    ) {
                        updates.status = "payment_review_required";
                        updates["reservation.status"] =
                            "review_required";
                        updates["reservation.reviewReason"] =
                            updates.paymentReviewReason;
                        updates["reservation.reviewAt"] =
                            Timestamp.now();
                    }

                    transaction.update(orderRef, updates);
                });

                return res.status(200).send(
                    "Pagamento encaminhado para revisão"
                );
            }

            await db.runTransaction(async (transaction) => {
                const currentDoc = await transaction.get(orderRef);

                if (!currentDoc.exists) {
                    return;
                }

                const currentOrder = currentDoc.data();

                if (
                    currentOrder.status !== "pending" ||
                    currentOrder.reservation?.status !== "active"
                ) {
                    return;
                }

                const currentPaymentId = String(
                    currentOrder.paymentId ?? ""
                ).trim();

                const incomingPaymentId = String(
                    paymentInfo.id ?? ""
                ).trim();

                if (
                    currentPaymentId &&
                    currentPaymentId !== incomingPaymentId
                ) {
                    transaction.update(orderRef, {
                        status: "payment_review_required",
                        paymentReviewReason: "different_payment_id",
                        paymentReviewAt: Timestamp.now(),
                        receivedPaymentId: incomingPaymentId,
                        receivedPaymentStatus: paymentStatus,
                        "reservation.status": "review_required",
                        "reservation.reviewReason": "different_payment_id",
                        "reservation.reviewAt": Timestamp.now(),
                    });

                    return;
                }

                transaction.update(orderRef, {
                    paymentId: incomingPaymentId,
                    paymentStatus,
                    paymentDetail: String(
                        paymentInfo.status_detail || ""
                    ),
                    paymentUpdatedAt: Timestamp.now(),
                });
            });

            return res.status(200).send(
                "Status do pagamento atualizado"
            );

        } catch (error) {
            logger.error(
                "Erro ao processar webhook do Mercado Pago.",
                {
                    message: error?.message,
                    status: error?.status,
                    code: error?.code,
                }
            );

            return res.status(500).send(
                "Erro ao processar notificação"
            );
        }
    };
}

module.exports = {
    createMercadoPagoWebhookHandler,
};
