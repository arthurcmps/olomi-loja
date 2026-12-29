const test = require("node:test");
const assert = require("node:assert/strict");

const {
    hasMatchingShippingCep,
} = require("../shipping_quote_validation");

test("frete: aceita CEPs iguais", () => {
    assert.equal(
        hasMatchingShippingCep({
            quoteCep: "25550120",
            deliveryCep: "25550120",
        }),
        true
    );
});

test("frete: aceita CEPs iguais com pontuação", () => {
    assert.equal(
        hasMatchingShippingCep({
            quoteCep: "25550-120",
            deliveryCep: "25550120",
        }),
        true
    );
});

test("frete: rejeita CEPs diferentes", () => {
    assert.equal(
        hasMatchingShippingCep({
            quoteCep: "25550120",
            deliveryCep: "20040002",
        }),
        false
    );
});

test("frete: rejeita CEP de entrega inválido", () => {
    assert.equal(
        hasMatchingShippingCep({
            quoteCep: "25550120",
            deliveryCep: "12345",
        }),
        false
    );
});

test("frete: rejeita CEP da cotação inválido", () => {
    assert.equal(
        hasMatchingShippingCep({
            quoteCep: "12345",
            deliveryCep: "12345123",
        }),
        false
    );
});

test("frete: rejeita CEP ausente", () => {
    assert.equal(
        hasMatchingShippingCep({
            quoteCep: "25550120",
            deliveryCep: "",
        }),
        false
    );
});
