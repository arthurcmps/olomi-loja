const crypto = require("crypto");

function verifyMercadoPagoWebhookSignature({
    signatureHeader,
    requestId,
    dataId,
    secret,
}) {
    const normalizedDataId = String(dataId || "").trim().toLowerCase();
    const normalizedRequestId = String(requestId || "").trim();

    if (!normalizedDataId || !normalizedRequestId || !secret) {
        return false;
    }

    const signatureParts = {};

    for (const part of String(signatureHeader || "").split(",")) {
        const [key, ...valueParts] = part.split("=");

        if (key && valueParts.length) {
            signatureParts[key.trim()] = valueParts.join("=").trim();
        }
    }

    const timestamp = signatureParts.ts;
    const receivedSignature = signatureParts.v1;

    if (
        !timestamp ||
        !receivedSignature ||
        !/^[a-f0-9]{64}$/i.test(receivedSignature)
    ) {
        return false;
    }

    const manifest =
        `id:${normalizedDataId};request-id:${normalizedRequestId};ts:${timestamp};`;

    const expectedSignature = crypto
        .createHmac("sha256", String(secret))
        .update(manifest)
        .digest("hex");

    const expectedBuffer = Buffer.from(expectedSignature, "hex");
    const receivedBuffer = Buffer.from(receivedSignature, "hex");

    return (
        expectedBuffer.length === receivedBuffer.length &&
        crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
    );
}

module.exports = { verifyMercadoPagoWebhookSignature };
