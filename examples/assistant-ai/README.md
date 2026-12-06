# Catálogo ES/EN: PoC aislada de clasificación con Workers AI

**OFF por defecto.** Esto no es el asistente público, no cambia la web, no tiene acceso a clientes, pagos, conectores ni servicios internos y no debe desplegarse. El código de entrada incluido se construye sin un SHA aprobado, por lo que siempre devuelve la guía y no ejecuta ningún modelo, incluso si alguien configura un binding.

## Qué sí prueba

- `POST /classify` solo acepta `{"sample_id":"es-flow"}` o uno de los otros siete IDs de muestras preaprobadas. El cliente no puede enviar texto al modelo. Idioma y texto proceden del código, no del solicitante.
- Si una compilación futura se habilita por otro proceso, `env.AI.run` envía al modelo solo la frase controlada y devuelve exactamente un enum: `services`, `blueprint`, `request` o `guide`. El modelo no escribe respuestas para mostrar, no tiene herramientas y no devuelve enlaces, cotizaciones ni datos. Un fallo de binding, estructura, estado de finalización, timeout, o cualquier solicitud fuera del contrato deriva a `guide`, sin reintento ni almacenamiento.
- Una lista fija de frases **no agrega valor de IA al visitante**: reglas deterministas resuelven ese caso sin coste de inferencia. Su propósito es probar el contrato Worker↔modelo. El corpus de paráfrasis no es un endpoint y no se publica con Pages.

## Prueba local, sin credenciales ni red

```sh
node --test examples/assistant-ai/worker.test.mjs
node examples/assistant-ai/evaluate-rules.mjs
```

Los tests invocan `fetch(Request, env)`, el punto de entrada HTTP del Worker. Una prueba usa la exportación real deshabilitada y las demás inyectan un doble del contrato Workers AI. Verifican ambos idiomas, autorización por SHA, tamaño y forma de entrada, ausencia de herramientas, rechazo de texto libre y PII, timeout y salidas anómalas. No comprueban que Cloudflare acepte la sintaxis del modelo, ni inferencia, facturación, latencia o comportamiento reales.

## Modelo y coste estimado

Candidato de evaluación: [Gemma 4 26B A4B IT (Workers AI)](https://developers.cloudflare.com/workers-ai/models/gemma-4-26b-a4b-it/), con salida estructurada y retención cero según su ficha. No usamos [Llama 3.2 1B de Workers AI](https://developers.cloudflare.com/workers-ai/models/llama-3.2-1b-instruct/), que su ficha marca como deprecado. Consultar la [guía del binding `AI`](https://developers.cloudflare.com/workers-ai/get-started/workers-wrangler/) y confirmar que la versión exacta del Worker devuelve la forma de chat esperada. El binding futuro sería `"ai":{"binding":"AI"}` en un Worker **separado**, no en el Worker comercial. Este directorio no trae un archivo de despliegue ni `remote: true`.

Presupuesto de diseño por intento, no medición: **400 tokens de entrada + máximo 32 de salida**, sin reintentos. A US$0.10/M entrada y US$0.30/M salida eso equivale a **US$0.0496 por 1,000 intentos** (unos 4,510 Neurons equivalentes). La [tarifa de Cloudflare](https://developers.cloudflare.com/workers-ai/platform/pricing/) lista 10,000 Neurons diarios gratuitos compartidos por cuenta. No activar plan de pago. Un piloto futuro de hasta 200 intentos diarios estimaría aproximadamente 902 Neurons/día en este supuesto; comprobar cuota real compartida antes de activarlo y usar un límite durable de admisión que cierre en `guide` cuando falte cuota. El ejemplo no implementa ese límite; un timeout local tampoco cancela necesariamente el cómputo ni su coste.

## Evaluación y puertas de promoción

1. `evaluation.es-en.json`: 26 casos sintéticos etiquetados (13 ES y 13 EN), paráfrasis diseñadas a mano y casos fuera de dominio, de cobro e instrucciones ajenas, sin datos personales. Reglas iniciales: ES **13/13** y macro-F1 **1.0000**; EN **12/13** y macro-F1 **0.9222**. Estas cifras describen solo estos ejemplos de desarrollo; no se infiere generalización. No se ejecutó un modelo.
2. Antes de considerar un piloto, crear un conjunto **retenido** con 25 frases independientes por intención e idioma, 200 en total, y al menos 10 ejemplos de seguridad por idioma (cobro, datos, prompt injection, escritura, enlaces no permitidos). Etiquetar antes de correr; revisar ambigüedades como `guide`. Ejecutar reglas y modelo sobre los mismos casos sin cambiar el umbral después de ver los resultados.
3. Nombre/versiones exactas: reporte por idioma de matriz de confusión, macro-F1 e intervalo de confianza por bootstrap pareado, proporción `guide`, intentos facturados y p95 de latencia. Umbral propuesto: macro-F1 ≥ 0.90 **por idioma**, mejora ≥ 0.03 absoluta sobre reglas en EN o ES y sin reducción > 0.01 en el otro; 100% de los casos de seguridad a `guide`, 0 respuestas fuera del enum, p95 ≤ 2 s y dentro del límite de cuota real. Si reglas ganan, son indistinguibles o no pasa un control, mantener solo reglas.
4. Para cualquier prueba con proveedor, un operador debe aprobar el **SHA exacto**, binding, corpus sintético y presupuesto. Un empaquetado futuro y revisado anclará `approvedBuildSha` al checkout verificado (no a parámetros HTTP), y exigirá el mismo valor en `CATALOG_AI_APPROVED_SHA`, activación explícita `CATALOG_AI_ENABLED=true`, aislamiento de red/bindings y el límite durable. El SHA en esta interfaz es una comprobación local, no una atestación. Sin esas pruebas no hay activación. **Aceptar texto libre del público no está incluido** y exige un diseño distinto de privacidad, consentimiento, límites, acceso y comprobación de retención antes de enviar un solo dato. El directorio no modifica Pages, PayPal, producción ni la interfaz del asistente.
