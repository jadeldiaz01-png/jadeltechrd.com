# Borrador PayPal Sandbox: candidato no ejecutado

**Cerrado por defecto.** El CLI solo verifica Git; no admite datos, credenciales ni habilitación del proveedor. Una futura composición protegida podrá invocar la biblioteca para crear un único borrador con un perfil Sandbox autorizado y una autoridad de reserva. Esa composición para recursos reales no existe aquí. Sin LIVE, envío, captura, cobros, suscripciones, cambios remotos ni despliegue.

```sh
node --test examples/catalog-payment-preflight/sandbox-runner/runner.test.mjs
node examples/catalog-payment-preflight/sandbox-runner/cli.mjs --verify-checkout <SHA-exacto>
```

**Antes de cualquier llamada real:** el HEAD debe ser el SHA exacto que aprobó el dueño y el árbol debe estar limpio. Vincular el origen del SHA externamente a checkout sellado (por ejemplo, contexto protegido de GitHub y manifiesto independiente); un valor de configuración o un callback simulado no acredita autorización. No guardar credenciales en el árbol. Verificar en el dashboard una app Business Sandbox aislada y un comprador Personal Sandbox generado, y pinnear los hashes de Client ID, beneficiario y destinatario de pruebas en un perfil protegido. Las formas permitidas son `sb-…@personal.example.com` y `sb-…@business.example.com`; ni el formato ni el hash por sí solos acreditan la cuenta o el aislamiento. Los valores usados en tests son ficciones, no cuentas comprobadas.

## Operación y recuperación

1. Congelar cotización y reserva antes de cualquier espera. Exigir cotización aceptada USD por encima del piloto, versión y digest de sus líneas, aprobación exacta no vencida y hash del destinatario. Solo un claim durable aprobado permite OAuth. La única mutación potencial es un POST de **borrador** con UUID estable de la reserva como `PayPal-Request-Id`, únicamente al origen Sandbox fijado. El cuerpo toma direcciones del perfil protegido, nunca del cliente. Ningún medio acepta envío, captura ni conciliación.
2. OAuth verifica scope de facturas; respuesta del POST debe tener una sola identidad de factura INV2 coherente. `bindKnownInvoice` fija ese ID antes de GET; `finalizeKnownInvoice` exige coincidencia de esa identidad y del monto por partida después de readback `DRAFT`. Un fallo/timeout retiene el claim, no repite POST, no cambia de vía ni libera la reserva. Incluso si solo falló OAuth, se conserva el claim por prudencia. La recuperación posterior debe ser de solo lectura y autorizada aparte para seguir siendo posible tras vencimiento.
3. El resultado expone estado, SHA, huellas y cantidades, sin IDs brutos, emails, tokens, cuerpos de PayPal o cambios contables. No verifica disponibilidad real del proveedor ni forma de respuesta de la cuenta. Si se omite un campo de identidad/importe requerido, se mantiene bloqueado. Un borrador no demuestra cobro ni ingreso real.

## Pruebas de integración locales

La prueba `runner-d1.test.mjs` conecta el mismo runner con un binding D1 real de **Miniflare local** y un doble PayPal en memoria. Reproduce una carrera de dos solicitudes con un único intento, vínculo y recibo, más un timeout que conserva el intento sin repetir el POST ni generar recibo. Verifica las filas autoritativas, incluyendo cero registros de pago. No es D1 remoto.

Para reproducir con Node 22 y Python 3 en un directorio de herramientas separado, instala `wrangler@4.127.1` con `npm install --ignore-scripts --no-audit --no-fund --no-package-lock`. Las pruebas rechazan versiones distintas de Wrangler, Miniflare 5.20260828.0-alpha y workerd 1.20260828.1. Ejecuta `NODE_PATH=<node_modules-de-herramientas> node --test examples/catalog-payment-preflight/sandbox-runner/runner-d1.test.mjs`; ninguna credencial es necesaria. La descarga de herramientas es independiente de la prueba y no contacta a PayPal ni D1 de Cloudflare.

## D1 aislado, no producción

El futuro ejecutor remoto tendría que proporcionar una autoridad D1 aislada (nunca D1 comercial) con `claimSandbox`, `bindKnownInvoice` y `finalizeKnownInvoice`, reserva común con checkout, lectura primaria/causal, autorización independiente de perfil y capacidad de recuperación tras fallo. Verificar el flujo primero en emulación local con el SHA exacto. Después solicitar una autorización distinta para un solo borrador con app Business Sandbox y cuenta Personal Sandbox aprobadas. No usar el workflow de captura ni reutilizar la autorización de una prueba anterior. El CLI actual nunca lee secretos, prepara recursos, ni llama a un proveedor.

Fuentes: [cuentas Sandbox](https://developer.paypal.com/sandbox-testing/accounts), [OAuth Sandbox](https://developer.paypal.com/api/rest/authentication), [Invoicing y su scope](https://developer.paypal.com/invoicing/core-concepts/), [Draft vs send](https://developer.paypal.com/api/invoicing), [identidad del invoicer](https://developer.paypal.com/invoicing/troubleshooting/).
