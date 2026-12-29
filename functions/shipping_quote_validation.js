function normalizeCep(value) {
    return String(value ?? "").replace(/\D/g, "");
}

function hasMatchingShippingCep({ quoteCep, deliveryCep }) {
    const normalizedQuoteCep = normalizeCep(quoteCep);
    const normalizedDeliveryCep = normalizeCep(deliveryCep);

    const validQuoteCep = /^\d{8}$/.test(normalizedQuoteCep);
    const validDeliveryCep = /^\d{8}$/.test(normalizedDeliveryCep);

    return (
        validQuoteCep &&
        validDeliveryCep &&
        normalizedQuoteCep === normalizedDeliveryCep
    );
}

module.exports = { hasMatchingShippingCep };
