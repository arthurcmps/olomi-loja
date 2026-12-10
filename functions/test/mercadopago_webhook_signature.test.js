const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
    verifyMercadoPagoWebhookSignature,
} = require("../mercadopago_webhook_signature");

const secret = "webhook-secret-for-tests";

function createSignature({ dataId, requestId, timestamp }) {
    const manifest =
        `id:${String(dataId).toLowerCase()};request-id:${requestId};ts:${timestamp};`;

    const digest = crypto
        .createHmac("sha256", secret)
        .update(manifest)
        .digest("hex");

    return `ts=${timestamp},v1=${digest}`;
}

test("webhook: aceita assinatura HMAC válida", () => {
    const dataId = "123456789";
    const requestId = "request-abc";
    const timestamp = "1733850000";

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            signatureHeader: createSignature({
                dataId,
                requestId,
                timestamp,
            }),
            requestId,
            dataId,
            secret,
        }),
        true
    );
});

test("webhook: normaliza data.id para minúsculas antes de validar", () => {
    const dataId = "AbC123";
    const requestId = "request-case";
    const timestamp = "1733850001";

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            signatureHeader: createSignature({
                dataId,
                requestId,
                timestamp,
            }),
            requestId,
            dataId: dataId.toUpperCase(),
            secret,
        }),
        true
    );
});

test("webhook: rejeita alteração de data.id", () => {
    const dataId = "payment-123";
    const requestId = "request-123";
    const timestamp = "1733850002";

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            signatureHeader: createSignature({
                dataId,
                requestId,
                timestamp,
            }),
            requestId,
            dataId: "payment-456",
            secret,
        }),
        false
    );
});

test("webhook: rejeita alteração de x-request-id", () => {
    const dataId = "payment-123";
    const requestId = "request-original";
    const timestamp = "1733850003";

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            signatureHeader: createSignature({
                dataId,
                requestId,
                timestamp,
            }),
            requestId: "request-alterado",
            dataId,
            secret,
        }),
        false
    );
});

test("webhook: rejeita segredo incorreto e assinatura adulterada", () => {
    const dataId = "payment-123";
    const requestId = "request-456";
    const timestamp = "1733850004";
    const signatureHeader = createSignature({
        dataId,
        requestId,
        timestamp,
    });

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            signatureHeader,
            requestId,
            dataId,
            secret: "wrong-secret",
        }),
        false
    );

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            signatureHeader: signatureHeader.replace(/(v1=)([a-f0-9])/, (_match, prefix, digit) => prefix + (digit === "0" ? "1" : "0")),
            requestId,
            dataId,
            secret,
        }),
        false
    );
});

test("webhook: rejeita cabeçalhos ausentes ou malformados", () => {
    const base = {
        requestId: "request-789",
        dataId: "payment-789",
        secret,
    };

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            ...base,
            signatureHeader: "",
        }),
        false
    );

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            ...base,
            signatureHeader: "ts=1,v1=not-a-sha256",
        }),
        false
    );

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            ...base,
            signatureHeader: "ts=1,v1=" + "a".repeat(64),
            requestId: "",
        }),
        false
    );

    assert.equal(
        verifyMercadoPagoWebhookSignature({
            ...base,
            signatureHeader: "ts=1,v1=" + "a".repeat(64),
            dataId: "",
        }),
        false
    );
});
