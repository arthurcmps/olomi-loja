const test = require("node:test");
const assert = require("node:assert/strict");
const { createPaymentLookup } = require("../payment_reconciliation");

function makeLookup(getImpl) {
    const calls = [];
    const warnings = [];
    const axios = {
        get: async (url, config) => {
            calls.push({ url, config });
            return getImpl(url, config, calls);
        },
    };
    const lookup = createPaymentLookup({
        axios,
        getAccessToken: () => "test-token",
        logger: { warn: (...args) => warnings.push(args) },
    });
    return { lookup, calls, warnings };
}

test("consulta diretamente quando paymentId existe", async () => {
    const payment = { id: 123, external_reference: "order-1" };
    const { lookup, calls } = makeLookup(async () => ({ data: payment }));

    const result = await lookup({ id: "order-1", paymentId: "123" });

    assert.deepEqual(result, { payment, multiple: false });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /\/v1\/payments\/123$/);
});

test("faz fallback por external_reference quando a consulta por ID retorna 404", async () => {
    const payment = { id: 456, external_reference: "order-2" };
    const { lookup, calls, warnings } = makeLookup(async (url) => {
        if (url.includes("/v1/payments/123")) {
            const error = new Error("Not found");
            error.response = { status: 404 };
            throw error;
        }
        return {
            data: {
                results: [payment],
                paging: { total: 1 },
            },
        };
    });

    const result = await lookup({ id: "order-2", paymentId: "123" });

    assert.deepEqual(result, { payment, multiple: false });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].config.params.external_reference, "order-2");
    assert.equal(warnings.length, 1);
});

test("não faz fallback quando a consulta por ID falha com erro diferente de 404", async () => {
    const error = new Error("Unauthorized");
    error.response = { status: 401 };
    const { lookup, calls } = makeLookup(async () => { throw error; });

    await assert.rejects(
        lookup({ id: "order-3", paymentId: "123" }),
        (received) => received === error
    );
    assert.equal(calls.length, 1);
});

test("marca como múltiplos quando a busca retorna mais de um pagamento", async () => {
    const { lookup } = makeLookup(async () => ({
        data: {
            results: [
                { id: 1, external_reference: "order-4" },
                { id: 2, external_reference: "order-4" },
            ],
            paging: { total: 2 },
        },
    }));

    const result = await lookup({ id: "order-4" });

    assert.deepEqual(result, { payment: null, multiple: true });
});

test("não aceita resultado de busca com external_reference divergente", async () => {
    const { lookup } = makeLookup(async () => ({
        data: {
            results: [{ id: 1, external_reference: "another-order" }],
            paging: { total: 1 },
        },
    }));

    const result = await lookup({ id: "order-5" });

    assert.deepEqual(result, { payment: null, multiple: false });
});
