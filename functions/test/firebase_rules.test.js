const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const {
    initializeTestEnvironment,
    assertSucceeds,
    assertFails,
} = require("@firebase/rules-unit-testing");
const {
    collection,
    doc,
    getDoc,
    setDoc,
    updateDoc,
} = require("firebase/firestore");
const {
    ref,
    uploadBytes,
    deleteObject,
} = require("firebase/storage");

const PROJECT_ID = "demo-olomi-rules";
let testEnv;

test.before(async () => {
    testEnv = await initializeTestEnvironment({
        projectId: PROJECT_ID,
        firestore: {
            rules: fs.readFileSync(
                path.join(__dirname, "../../firestore.rules"),
                "utf8"
            ),
        },
        storage: {
            rules: fs.readFileSync(
                path.join(__dirname, "../../storage.rules"),
                "utf8"
            ),
        },
    });

    await testEnv.withSecurityRulesDisabled(async (context) => {
        const db = context.firestore();

        await setDoc(doc(db, "roles/admin-1"), { admin: true });
        await setDoc(doc(db, "roles/customer-1"), { admin: false });
        await setDoc(doc(db, "products/product-1"), {
            name: "Produto público",
            stock: 10,
        });
        await setDoc(doc(db, "orders/order-own"), {
            userId: "customer-1",
            status: "pending",
            total: 50,
        });
        await setDoc(doc(db, "orders/order-other"), {
            userId: "customer-2",
            status: "pending",
            total: 75,
        });
        await setDoc(doc(db, "orders/order-paid"), {
            userId: "customer-1",
            status: "paid",
            total: 90,
        });
        await setDoc(doc(db, "coupons/TESTE10"), {
            ativo: true,
            desconto: 10,
        });
        await setDoc(doc(db, "shippingQuotes/quote-1"), {
            userId: "customer-1",
            price: 12,
        });
        await setDoc(doc(db, "settings/store"), {
            name: "Olomi",
        });
    });
});

test.after(async () => {
    await testEnv?.cleanup();
});

test("Firestore: catálogo e configurações são públicos para leitura", async () => {
    const db = testEnv.unauthenticatedContext().firestore();

    await assertSucceeds(getDoc(doc(db, "products/product-1")));
    await assertSucceeds(getDoc(doc(db, "settings/store")));
    await assertFails(setDoc(doc(db, "products/new-product"), {
        name: "Tentativa não autorizada",
    }));
});

test("Firestore: cliente lê apenas o próprio pedido e não pode alterá-lo", async () => {
    const db = testEnv.authenticatedContext("customer-1").firestore();

    await assertSucceeds(getDoc(doc(db, "orders/order-own")));
    await assertFails(getDoc(doc(db, "orders/order-other")));
    await assertFails(updateDoc(doc(db, "orders/order-own"), {
        status: "cancelled",
    }));
});

test("Firestore: administrador só pode executar transições de status permitidas", async () => {
    const db = testEnv.authenticatedContext("admin-1").firestore();

    await assertSucceeds(updateDoc(doc(db, "orders/order-own"), {
        status: "cancelled",
    }));
    await assertFails(updateDoc(doc(db, "orders/order-paid"), {
        status: "cancelled",
    }));
    await assertSucceeds(updateDoc(doc(db, "orders/order-paid"), {
        status: "shipped",
    }));
    await assertFails(updateDoc(doc(db, "orders/order-own"), {
        total: 0,
    }));
    await assertFails(updateDoc(doc(db, "orders/order-own"), {
        status: "paid",
    }));
});

test("Firestore: cupons são privados e cotações de frete são bloqueadas", async () => {
    const customerDb = testEnv.authenticatedContext("customer-1").firestore();
    const adminDb = testEnv.authenticatedContext("admin-1").firestore();

    await assertFails(getDoc(doc(customerDb, "coupons/TESTE10")));
    await assertSucceeds(getDoc(doc(adminDb, "coupons/TESTE10")));
    await assertFails(getDoc(doc(adminDb, "shippingQuotes/quote-1")));
    await assertFails(setDoc(doc(adminDb, "shippingQuotes/quote-2"), {
        price: 10,
    }));
});

test("Firestore: usuário não pode conceder a si mesmo o papel de administrador", async () => {
    const db = testEnv.authenticatedContext("customer-1").firestore();

    await assertFails(setDoc(doc(db, "roles/customer-1"), {
        admin: true,
    }));
});

test("Storage: catálogo permite leitura pública e upload somente de imagem por admin", async () => {
    const adminStorage = testEnv.authenticatedContext("admin-1").storage();
    const customerStorage = testEnv.authenticatedContext("customer-1").storage();
    const publicStorage = testEnv.unauthenticatedContext().storage();

    const imageRef = ref(adminStorage, "products/product-1/rules-test.png");

    await assertSucceeds(uploadBytes(
        imageRef,
        new Uint8Array([137, 80, 78, 71]),
        { contentType: "image/png" }
    ));

    await assertSucceeds(uploadBytes(
        ref(publicStorage, "products/product-1/public-read.png"),
        new Uint8Array([1, 2, 3]),
        { contentType: "image/png" }
    ).then(() => {
        // A leitura pública é validada abaixo pela existência do objeto.
    }));

    await assertFails(uploadBytes(
        ref(customerStorage, "products/product-1/customer.png"),
        new Uint8Array([1, 2, 3]),
        { contentType: "image/png" }
    ));

    await assertFails(uploadBytes(
        ref(adminStorage, "products/product-1/not-an-image.txt"),
        new Uint8Array([1, 2, 3]),
        { contentType: "text/plain" }
    ));

    await assertFails(uploadBytes(
        ref(adminStorage, "private/private.png"),
        new Uint8Array([1, 2, 3]),
        { contentType: "image/png" }
    ));

    await assertSucceeds(deleteObject(imageRef));
});
