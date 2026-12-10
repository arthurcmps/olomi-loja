function createPaymentLookup({ axios, getAccessToken, logger = console }) {
    if (!axios || typeof axios.get !== "function") {
        throw new TypeError("A valid axios client is required.");
    }

    if (typeof getAccessToken !== "function") {
        throw new TypeError("An access-token provider is required.");
    }

    return async function getPaymentForReconciliation(order) {
        const token = getAccessToken();

        const headers = {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        };

        const paymentId = String(order.paymentId || "").trim();

        // Se já temos o ID, consulta diretamente.
        // Em caso de 404, tenta recuperar pela external_reference: a criação
        // pode ter sido concluída no Mercado Pago sem que o ID chegasse ao Firestore.
        if (paymentId) {
            try {
                const response = await axios.get(
                    `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
                    {
                        headers,
                        timeout: 15000,
                    }
                );

                return {
                    payment: response.data,
                    multiple: false,
                };
            } catch (error) {
                const status = Number(
                    error?.response?.status || error?.status || 0
                );

                // Somente 404 autoriza a busca alternativa.
                // Erros transitórios/autenticação continuam sendo propagados
                // para impedir liberação indevida da reserva.
                if (status !== 404) {
                    throw error;
                }

                logger.warn(
                    "Pagamento não encontrado pelo ID; tentando external_reference.",
                    { orderId: String(order.id || "").trim(), paymentId }
                );
            }
        }

        // Sem ID ou ID não encontrado: procura pelo ID do pedido usado como external_reference.
        const orderId = String(order.id || "").trim();

        if (!orderId) {
            throw new Error("ORDER_ID_NOT_AVAILABLE");
        }

        const createdAt = order.reservation?.createdAt || order.createdAt;

        const beginDate = createdAt?.toDate
            ? new Date(
                createdAt.toDate().getTime() - 5 * 60 * 1000
            ).toISOString()
            : new Date(
                Date.now() - 24 * 60 * 60 * 1000
            ).toISOString();

        const response = await axios.get(
            "https://api.mercadopago.com/v1/payments/search",
            {
                headers,
                timeout: 15000,
                params: {
                    sort: "date_created",
                    criteria: "desc",
                    external_reference: orderId,
                    range: "date_created",
                    begin_date: beginDate,
                    end_date: new Date().toISOString(),
                    limit: 50,
                    offset: 0,
                },
            }
        );

        const results = Array.isArray(response.data?.results)
            ? response.data.results
            : [];

        const matchingPayments = results.filter(
            (payment) =>
                String(payment.external_reference || "").trim() === orderId
        );

        const total = Number(response.data?.paging?.total || 0);

        if (matchingPayments.length > 1 || total > 1) {
            return {
                payment: null,
                multiple: true,
            };
        }

        return {
            payment: matchingPayments[0] || null,
            multiple: false,
        };
    };
}

module.exports = { createPaymentLookup };
