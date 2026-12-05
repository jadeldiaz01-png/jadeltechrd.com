# Diagnóstico de conectividad Sandbox: solo lectura

Candidato para un ejecutor privado de confianza con Node.js 24. No está conectado a un workflow ni desplegado. La huella de la cuenta de Cloudflare y del UUID de D1 está fijada al entorno aislado con la base `jadel-catalog-invoice-sandbox-draft01`.

1. Probar offline: `node --test ops/sandbox-connectivity/probe.test.mjs`.
2. Inyectar desde el almacén protegido del ejecutor las credenciales de la app `jadeltechrd-sandbox` en `JTD_SANDBOX_PAYPAL_CLIENT_ID` y `JTD_SANDBOX_PAYPAL_CLIENT_SECRET`, y un token Cloudflare **D1 Read** limitado a la cuenta **Jadel Tech RD Sandbox** en `JTD_SANDBOX_D1_READ_TOKEN`. Configurar también `JTD_SANDBOX_CF_ACCOUNT_ID` y `JTD_SANDBOX_D1_DATABASE_ID` en el ejecutor protegido; la huella rechaza cualquier otro destino antes de abrir conexiones. No usar credenciales Live, no introducirlas en el historial de terminal ni en Git, y no permitir PRs no confiables en el ejecutor. Los valores no se incluyen en este parche.
3. Con el SHA revisado y desde ese ejecutor: `node ops/sandbox-connectivity/probe.mjs --sandbox-read-only`. Solo `PASS_READ_ONLY` con ambos servicios en PASS verifica conectividad. La identidad de la app se establece al provisionar su par de credenciales desde el panel Sandbox; el resultado HTTP por sí solo no identifica el nombre de la app.

PayPal emite un token OAuth Sandbox y responde a un GET de Invoicing, cuyo cuerpo se descarta. D1 ejecuta un único SELECT literal por REST. Se rechazan redirecciones; no hay reintentos, creación de facturas, migraciones, Worker, envíos, capturas ni llamadas a Live. Un PASS no certifica permiso de escritura, capacidad de cobro o conciliación.

Fuentes: https://developer.paypal.com/api/invoicing/v2/invoices-list/ y https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/.
