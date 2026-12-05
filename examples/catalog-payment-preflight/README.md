# Cobro único por servicio: contrato offline de ruteo y conciliación

Este ejemplo está **desconectado**. No ofrece un checkout, no llama APIs ni escribe en D1, no envía ni crea facturas, no toca Pages ni el Worker comercial, no cambia el tope, no configura suscripciones y no modifica autoridad financiera. El resultado jamás autoriza ejecutar o registrar un cobro.

## Qué reutilizamos

- [Guía existente de cotización para los 11 servicios](../../docs/paypal-all-services-quote-gate.md) y [pruebas de cobertura de cotización y Sandbox simulado](../../commercial-runtime/test/paypal-all-services.test.mjs). El Worker comercial ya usa líneas de cotización, separa mensualidades del total inicial y rechaza checkout por encima del límite LIVE antes de la llamada a PayPal.
- [Catálogo canónico del runtime](../../commercial-runtime/src/service-pricing.mjs): el ejemplo importa el validador y su versión, no copia precios. Una cotización fija puede ser exacta o desde un mínimo según la partida. El ejemplo solo usa una cotización final aceptada y un total verificable, nunca el precio del navegador. Si la versión vigente cambia, se exige un mecanismo de lectura del catálogo histórico aprobado; por ahora, versiones distintas quedan en revisión.

## Ruta de preparación

| Importe inicial de la cotización aceptada | Resultado del ejemplo | Lo que no significa |
|---|---|---|
| Mayor que cero y hasta US$250 | Candidato al checkout piloto ya gobernado | No crea orden ni habilita cobro. |
| Mayor que US$250 | Candidato a factura comercial separada | No está implementada la emisión. No dividir importes para evadir el tope. |
| Sin aceptación humana/política, fuera de vigencia, moneda distinta de USD o datos conflictivos | Bloqueado | No se asume ni se reutiliza una autorización antigua. |

Con una sola unidad inicial al precio de referencia, **2 de 11** quedarían en el piloto: Arquitectura desde US$250 y CineForge desde US$180 por unidad. Los otros **9 de 11** se clasifican para revisión de factura, no para cobro inmediato. El alcance, el importe final, cantidades y la suma de todas las partidas iniciales pueden mover una cotización a otra ruta. Mensualidades y packs mensuales se excluyen explícitamente; un pago inicial no crea una suscripción. El piloto de pago tampoco certifica la entrega de ninguno de los servicios.

## Conciliación por partida

`evaluateCatalogPayment` es el punto de entrada real del **ejemplo offline**. Recibe proyecciones minimizadas de una cotización y, opcionalmente, evidencia de factura. Los campos están en el contrato y las pruebas. No son un formato de recepción HTTP ni el JSON literal de PayPal. Nunca se deben construir con datos del navegador ni aceptar indicadores `VERIFIED` de un solicitante.

1. La cotización y sus líneas provienen de un futuro registro autorizado e inmutable vinculado al alcance aceptado (`quote_id`, versión, fecha, política, total, partidas y versión del catálogo). Una factura se vincula previamente y una sola vez a esa cotización, con cuenta/beneficiario aprobado. La referencia de la factura puede mapearse desde `detail.reference` en [Invoice v2](https://developer.paypal.com/api/invoicing/v2/definitions/invoice/). El correlativo de partida debe emitirse y conservarse de manera inequívoca y demostrada en un contrato Sandbox; no se presupone que PayPal exponga un campo `line_ref` nativo.
2. Un futuro adaptador autenticado verifica la firma del webhook con el ID correcto y obtiene por separado la factura y un comprobante de transacción PayPal del beneficiario. No se debe inferir presencia, estado, titular, importe, saldo o reembolso ausentes. Los estados de factura `PAID`, `PAYMENT_PENDING`, `PARTIALLY_PAID` y `MARKED_AS_PAID` son distintos. El [evento `INVOICING.INVOICE.PAID`](https://developer.paypal.com/platforms/invoicing/reference/invoicing-webhooks/) también puede referirse a pagos parciales o pendientes, y [marcar el pago manualmente puede emitirlo](https://developer.paypal.com/api/invoicing/webhooks/).
3. Solo se acepta la proyección de factura `PAID`, saldo y reembolso cero y un único pago `PAYPAL` con evidencia autenticada de estado `COMPLETED`, identidad del beneficiario, referencia, monto, moneda y coincidencia exacta de **cada** partida inicial. La validación genera una propuesta de asignación del importe bruto por servicio. No infiere importe neto ni comisiones. Descuentos, impuestos, comisiones de factura no modeladas, cambios de cantidad, múltiples pagos, notas de crédito, reembolsos y cambios posteriores van a revisión. No se empareja por descripción/título ni por total solamente.
4. Reenviar el mismo evento o recibir otro evento de la misma transacción produce un no-op cuando todo corresponde al mismo recibo. La simulación bloquea conflictos de cotización, factura, transacción o evento. **No es un bloqueo durable**. Reutilizar las restricciones actuales de órdenes, ledger y conciliación del checkout; antes de tocar al proveedor, reservar transaccionalmente un único instrumento/canal por cotización entre checkout y factura. Añadir evidencia de unicidad del identificador de transacción real por proveedor (más allá del ID de evento), unicidad de proveedor + factura y de proveedor + evento; enlazar cada asignación contable futura al `quote_item_id` de D1. Probar concurrencia, eventos fuera de orden y restauración. No proponer cambios de tablas ni migraciones en este ejemplo.

## Verificación y trabajo pendiente

```sh
node --test examples/catalog-payment-preflight/contract.test.mjs
node --test commercial-runtime/test/paypal-all-services.test.mjs
```

Las nuevas pruebas ejercitan el punto de entrada con 11 cotizaciones sintéticas, US$250.00/250.01, sumas, exclusión de recurrentes, líneas y datos diferentes con totales iguales, identidad del comerciante, estado parcial/pendiente/manual, firma verificada y duplicados. No se prueba el contrato remoto de Invoice v2 ni disponibilidad de la cuenta. Antes de conectar, acreditar elegibilidad del comerciante para [facturación comercial de PayPal RD](https://www.paypal.com/do/business/accept-payments/invoice?locale.x=es_US), tratar costos fiscales y facturación por separado, demostrar contrato y restauración en Sandbox con credenciales aisladas, revisar el SHA y la deduplicación durable, y obtener autorizaciones separadas para emisión/envío/integración. Para acreditar ingresos reales: comprador genuino y liquidación conciliada, sin autopagos de prueba.
