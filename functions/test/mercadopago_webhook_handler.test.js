
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

const {
    createMercadoPagoWebhookHandler,
} = require("../mercadopago_webhook_handler");

const SECRET = "webhook-secret-for-tests";
const PAYMENT_ID = "123456789";
const ORDER_ID = "order-test-001";
const REQUEST_ID = "request-test-001";
const TIMESTAMP = "1733850000";

function createSignature() {
    const manifest =
        `id:${PAYMENT_ID};request-id:${REQUEST_ID};ts:${TIMESTAMP};`;

    const digest = crypto
        .createHmac("sha256", SECRET)
        .update(manifest)
        .digest("hex");

    return `ts=${TIMESTAMP},v1=${digest}`;
}

function createResponse() {
    return {
        statusCode: null,
        body: null,

        status(code) {
            this.statusCode = code;
            return this;
        },

        send(body) {
            this.body = body;
            return this;
        },
    };
}

function createTestEnvironment(options = {}) {
    const order = options.order === undefined
        ? {
            total: 100,
            paymentId: PAYMENT_ID,
            status: "pending",
            reservation: { status: "active" },
        }
        : options.order;

    const paymentInfo = options.paymentInfo || {
        id: PAYMENT_ID,
        external_reference: ORDER_ID,
        transaction_amount: 100,
        currency_id: "BRL",
        status: "approved",
        status_detail: "accredited",
    };

    const calls = {
        paymentLookup: [],
        manualReview: [],
        settlement: [],
        release: [],
        warnings: [],
        errors: [],
        infos: [],
        transactionUpdates: [],
    };

    const orderRef = {
        async get() {
            return {
                exists: order !== null,
                data: () => order,
            };
        },
    };

    const db = {
        collection(name) {
            assert.equal(name, "orders");

            return {
                doc(id) {
                    assert.equal(id, ORDER_ID);
                    return orderRef;
                },
            };
        },

        async runTransaction(callback) {
            const transaction = {
                async get() {
                    return {
                        exists: order !== null,
                        data: () => order,
                    };
                },

                update(ref, updates) {
                    calls.transactionUpdates.push(updates);
                },
            };

            return callback(transaction);
        },
    };

    const handler = createMercadoPagoWebhookHandler({
        getWebhookSecret: () => SECRET,

        getPaymentInfo: async (id) => {
            calls.paymentLookup.push(id);
            return paymentInfo;
        },

        getFirestore: () => db,

        Timestamp: {
            now: () => new Date("2026-12-10T12:00:00.000Z"),
        },

        logger: {
            warn: (...args) => calls.warnings.push(args),
            error: (...args) => calls.errors.push(args),
            info: (...args) => calls.infos.push(args),
        },

        markPaymentForManualReview: async (...args) => {
            calls.manualReview.push(args);
        },

        settleApprovedOrder: async (...args) => {
            calls.settlement.push(args);
            return { success: true };
        },

        releaseOrderReservation: async (...args) => {
            calls.release.push(args);
            return { success: true };
        },
    });

    const req = {
        method: "POST",
        body: {
            type: "payment",
            data: { id: PAYMENT_ID },
        },
        query: {},

        get(name) {
            if (name === "x-signature") {
                return options.signature === undefined
                    ? createSignature()
                    : options.signature;
            }

            if (name === "x-request-id") {
                return REQUEST_ID;
            }

            return "";
        },
    };

    return {
        handler,
        req,
        res: createResponse(),
        calls,
    };
}

test("webhook: rejeita métodos diferentes de POST", async () => {
    const env = createTestEnvironment();

    env.req.method = "GET";

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 405);
    assert.equal(env.calls.paymentLookup.length, 0);
});

test("webhook: ignora eventos que não sejam payment", async () => {
    const env = createTestEnvironment();

    env.req.body.type = "merchant_order";

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 200);
    assert.equal(env.res.body, "Evento ignorado");
    assert.equal(env.calls.paymentLookup.length, 0);
});

test("webhook: rejeita assinatura inválida sem consultar pagamento", async () => {
    const env = createTestEnvironment({
        signature: "ts=123,v1=assinatura-invalida",
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 401);
    assert.equal(env.calls.paymentLookup.length, 0);
});

test("webhook: processa pagamento aprovado", async () => {
    const env = createTestEnvironment();

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 200);
    assert.equal(env.res.body, "Pagamento processado");

    assert.deepEqual(
        env.calls.paymentLookup,
        [PAYMENT_ID]
    );

    assert.equal(env.calls.settlement.length, 1);
    assert.equal(env.calls.release.length, 0);
    assert.equal(env.calls.manualReview.length, 0);

    assert.equal(
        env.calls.settlement[0][0],
        ORDER_ID
    );
});

test("webhook: libera reserva quando pagamento é rejeitado", async () => {
    const env = createTestEnvironment({
        paymentInfo: {
            id: PAYMENT_ID,
            external_reference: ORDER_ID,
            transaction_amount: 100,
            currency_id: "BRL",
            status: "rejected",
        },
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 200);
    assert.equal(env.res.body, "Reserva processada");

    assert.equal(env.calls.release.length, 1);
    assert.equal(env.calls.settlement.length, 0);

    assert.deepEqual(
        env.calls.release[0],
        [
            ORDER_ID,
            "payment_rejected",
            "rejected",
            "cancelled",
            PAYMENT_ID,
        ]
    );
});

test("webhook: libera reserva quando pagamento é cancelado", async () => {
    const env = createTestEnvironment({
        paymentInfo: {
            id: PAYMENT_ID,
            external_reference: ORDER_ID,
            transaction_amount: 100,
            currency_id: "BRL",
            status: "cancelled",
        },
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 200);
    assert.equal(env.calls.release.length, 1);
    assert.equal(env.calls.release[0][1], "payment_cancelled");
});

test("webhook: encaminha divergência de valor para revisão", async () => {
    const env = createTestEnvironment({
        paymentInfo: {
            id: PAYMENT_ID,
            external_reference: ORDER_ID,
            transaction_amount: 90,
            currency_id: "BRL",
            status: "approved",
        },
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 200);
    assert.equal(
        env.res.body,
        "Pagamento encaminhado para revisão"
    );

    assert.equal(env.calls.manualReview.length, 1);
    assert.equal(env.calls.settlement.length, 0);

    assert.equal(
        env.calls.manualReview[0][1],
        "payment_amount_or_currency_mismatch"
    );
});

test("webhook: encaminha moeda diferente de BRL para revisão", async () => {
    const env = createTestEnvironment({
        paymentInfo: {
            id: PAYMENT_ID,
            external_reference: ORDER_ID,
            transaction_amount: 100,
            currency_id: "USD",
            status: "approved",
        },
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 200);
    assert.equal(env.calls.manualReview.length, 1);
    assert.equal(env.calls.settlement.length, 0);
});

test("webhook: impede associação de outro paymentId ao pedido", async () => {
    const env = createTestEnvironment({
        order: {
            total: 100,
            paymentId: "outro-payment-id",
            status: "pending",
            reservation: { status: "active" },
        },
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 200);
    assert.equal(env.calls.manualReview.length, 1);
    assert.equal(
        env.calls.manualReview[0][1],
        "different_payment_id"
    );

    assert.equal(env.calls.settlement.length, 0);
});

test("webhook: retorna 500 quando pedido associado não existe", async () => {
    const env = createTestEnvironment({
        order: null,
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 500);
    assert.equal(env.res.body, "Pedido não encontrado");
    assert.equal(env.calls.settlement.length, 0);
});

test("webhook: registra pagamento pendente sem liquidar pedido", async () => {
    const env = createTestEnvironment({
        paymentInfo: {
            id: PAYMENT_ID,
            external_reference: ORDER_ID,
            transaction_amount: 100,
            currency_id: "BRL",
            status: "pending",
            status_detail: "pending_waiting_payment",
        },
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 200);
    assert.equal(
        env.res.body,
        "Status do pagamento atualizado"
    );

    assert.equal(env.calls.transactionUpdates.length, 1);
    assert.equal(env.calls.settlement.length, 0);
    assert.equal(env.calls.release.length, 0);

    assert.equal(
        env.calls.transactionUpdates[0].paymentStatus,
        "pending"
    );
});

test("webhook: encaminha estorno para revisão sem liberar estoque", async () => {
    const env = createTestEnvironment({
        paymentInfo: {
            id: PAYMENT_ID,
            external_reference: ORDER_ID,
            transaction_amount: 100,
            currency_id: "BRL",
            status: "refunded",
        },
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 200);
    assert.equal(
        env.res.body,
        "Pagamento encaminhado para revisão"
    );

    assert.equal(env.calls.transactionUpdates.length, 1);
    assert.equal(env.calls.release.length, 0);
    assert.equal(env.calls.settlement.length, 0);

    assert.equal(
        env.calls.transactionUpdates[0].paymentStatus,
        "refunded"
    );
});

test("webhook: devolve 500 quando a consulta ao Mercado Pago falha", async () => {
    const env = createTestEnvironment();

    env.handler = createMercadoPagoWebhookHandler({
        getWebhookSecret: () => SECRET,

        getPaymentInfo: async () => {
            throw new Error("Falha simulada na API");
        },

        getFirestore: () => {
            throw new Error("Não deveria consultar Firestore");
        },

        Timestamp: {
            now: () => new Date(),
        },

        logger: {
            warn: () => { },
            error: (...args) => env.calls.errors.push(args),
            info: () => { },
        },

        markPaymentForManualReview: async () => { },
        settleApprovedOrder: async () => { },
        releaseOrderReservation: async () => { },
    });

    await env.handler(env.req, env.res);

    assert.equal(env.res.statusCode, 500);
    assert.equal(
        env.res.body,
        "Erro ao processar notificação"
    );

    assert.equal(env.calls.errors.length, 1);
});
