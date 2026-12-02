# Architecture Decision Records (ADRs) — `fx-sentinel-engine`

Este documento registra las decisiones arquitectónicas clave de `fx-sentinel-engine`, el problema real de producción que cada una resuelve, las alternativas descartadas y sus compromisos (*trade-offs*).

---

## ADR-001: JavaScript ESM Estricto con `JSDoc + checkJs` en lugar de Compilación TypeScript

- **Estado**: Aceptado.
- **Contexto**: Los equipos backend necesitan seguridad de tipos estricta (`strictNullChecks`, `noImplicitAny`, contratos de puertos) sin introducir complejidad de *bundlers*, mapas de fuentes (*sourcemaps*) rotos en *stack traces* de producción ni pasos de transpilación obligatorios.
- **Decisión**: Usar Node.js ES Modules nativos (`"type": "module"`) junto con `jsconfig.json` configurado con `"allowJs": true`, `"checkJs": true` y `"strict": true`. Todo puerto, entidad, DTO y función se documenta con JSDoc estricto y se valida en CI con `tsc --noEmit`.
- **Consecuencias**:
  - **Positivas**: El código que se depura y se ejecuta en producción es byte por byte idéntico al código fuente; cero paso de build; arranque instantáneo en Docker y CLI.
  - **Trade-offs**: La sintaxis de tipos complejos en JSDoc es ligeramente más verbosa que en `.ts`, pero obliga a diseñar interfaces más limpias y simples.

---

## ADR-002: Arquitectura Hexagonal (Ports & Adapters) y Regla de Dependencia

- **Estado**: Aceptado.
- **Contexto**: En microservicios financieros, los proveedores externos cambian con frecuencia (migrar de SQLite a PostgreSQL, alternar entre Gemini y Claude, añadir un consumidor de Kafka junto al servidor HTTP).
- **Decisión**: Estructurar el proyecto en 4 anillos concéntricos con dependencia estricta hacia el centro:
  1. `src/domain/`: Entidades, Value Objects, Servicios de Dominio y `DomainError`. **Cero I/O, cero imports hacia capas externas.**
  2. `src/application/`: Puertos (contratos JSDoc en `src/application/ports/index.js`) y Casos de Uso (`ProcessSettlementUseCase`, `EvaluateSlippageUseCase`).
  3. `src/infrastructure/`: Adaptadores salientes (`SqliteLedgerStore`, `JsonLedgerStore`, `LlmRiskAdapter`, `FxRateAdapter`), resiliencia y observabilidad.
  4. `src/interfaces/`: Adaptadores entrantes (`WebhookServer`, `CliRunner`).
  5. `src/bootstrap.js`: Único *Composition Root* que inyecta dependencias concretas.
- **Consecuencias**:
  - Toda la suite de dominio (27 tests) y aplicación (16 tests) corre en <400 ms sin tocar red ni disco.
  - Cambiar de SQLite a JSON atómico (o futuro PostgreSQL) requiere implementar los 3 puertos sin modificar ningún caso de uso.

---

## ADR-003: Value Object `Money` sobre `BigInt` y Redondeo Bancario (*Round Half-to-Even*)

- **Estado**: Aceptado.
- **Contexto**: El tipo `number` de JavaScript (IEEE-754 float64) no puede representar exactamente fracciones decimales base-10 (`0.1 + 0.2 === 0.30000000000000004`) y pierde precisión entera por encima de `2^53 - 1`. Además, el redondeo escolar (`Math.round`, *half-up*) introduce un sesgo estadístico positivo sobre millones de transacciones.
- **Decisión**:
  - `Money` almacena montos exclusivamente en unidades mínimas enteras como `BigInt` (`minorUnits`), asociado a una divisa validada y su escala decimal ISO-4217 (`USD=2`, `JPY=0`, `BHD=3`, `USDC=6`).
  - `Money.fromDecimal()` rechaza precisión decimal excedente en lugar de truncar silenciosamente.
  - `convertWithRate()` y `multiplyByBps()` operan en aritmética entera escalada y aplican **Round Half-to-Even (Banker's Rounding)** en empates exactos `.5`.
  - `toJSON()` serializa `minorUnits` como `string` para impedir crashes de `JSON.stringify(BigInt)`.
- **Consecuencias**: Cero descuadres contables por deriva de punto flotante y soporte nativo para volúmenes institucionales arbitrariamente grandes.

---

## ADR-004: Idempotencia en Doble Capa y Reserva de Liquidez en Dos Fases

- **Estado**: Aceptado.
- **Contexto**: Los sistemas de webhooks garantizan entrega *at-least-once*. Si dos copias del mismo evento llegan en el mismo milisegundo (antes del `COMMIT` del primero), consultar solo la base de datos produce una condición de carrera (*TOCTOU*) y doble liquidación. Asimismo, descontar liquidez antes de confirmar el ledger puede dejar fondos retenidos si falla la escritura.
- **Decisión**:
  1. **Doble capa de idempotencia**:
     - Mapa en memoria `#inFlightByKey` (*single-flight pattern*) que colapsa peticiones simultáneas sobre la misma promesa.
     - Restricción `UNIQUE (idempotency_key)` en SQLite para deduplicar reintentos posteriores o tras reinicios.
  2. **Reserva en dos fases (`LiquidityPool`) + Lock por divisa (`runInLock`)**:
     - Fase 1: `pool.reserve(executedOutput + hedgeBuffer)` mueve saldo de `available` a `reserved`.
     - Fase 2A: se confirma `tx.settle()` y se persiste el ledger; luego `pool.commitReservation()`.
     - Fase 2B (compensación): si falla el guardado del ledger, se ejecuta `pool.releaseReservation()`, se rehidrata el snapshot pre-liquidación y se enruta a `FAILED_DLQ` (jamás se reporta `SETTLED` tras un rollback).
- **Nota de escalado horizontal**: En un despliegue multi-réplica (N pods), el bloqueo en memoria `runInLock` y `#inFlightByKey` se reemplaza mediante un adaptador distribuido (p. ej. `SELECT ... FOR UPDATE` en PostgreSQL o Redis Redlock) manteniendo intactos los puertos de aplicación.

---

## ADR-005: Patrones de Resiliencia Implementados desde Cero (Cero Dependencias de Runtime)

- **Estado**: Aceptado.
- **Contexto**: Dependencias externas de resiliencia suelen ocultar sus máquinas de estado, añadir decenas de paquetes transitivos (riesgo de *supply chain*) y dificultar pruebas deterministas del tiempo.
- **Decisión**: Implementar explícitamente en `src/infrastructure/resilience/`:
  - **`CircuitBreaker`**: 3 estados (`CLOSED` → `OPEN` → `HALF_OPEN`), con predicado `isFailure` que excluye `DomainError` (las reglas de negocio que rechazan operaciones no deben abrir el disyuntor de red).
  - **`RetryPolicy`**: *Exponential Backoff* con **Full Jitter** (`random(0, min(maxDelay, base * 2^attempt))`) para evitar *Thundering Herd*, con `AbortSignal` para apagado limpio.
  - **`WorkerPool`**: semáforo FIFO de concurrencia acotada con contrapresión (`maxQueueSize` → `QueueOverflowError`) y `drain()`.
  - **Degradación elegante de IA**: si el Circuit Breaker del LLM se abre, `ProcessSettlementUseCase` degrada a un evaluador heurístico determinista (`isFallback: true`, configurable vía `ALLOW_HEURISTIC_FALLBACK`).

---

## ADR-006: Persistencia SQLite WAL Nativa (`node:sqlite`) + Fallback Atómico en Disco

- **Estado**: Aceptado.
- **Contexto**: Para un motor portable y educativo de nivel producción, requerimos transacciones ACID y consultas rápidas sin exigir levantar un cluster externo, además de garantizar que el fallback en disco jamás corrompa el ledger ante un `SIGKILL`.
- **Decisión**:
  - Adaptador primario `SqliteLedgerStore` usando `node:sqlite` (`DatabaseSync`) con `PRAGMA journal_mode = WAL` y `PRAGMA busy_timeout = 5000`.
  - Adaptador secundario `JsonLedgerStore` sobre `AtomicFileStore`, que aplica el patrón POSIX **Write-Then-Rename** (escribir archivo temporal → `fsync()` → `rename()` atómico).
- **Máquina de estados del Aggregate `Transaction`**:

```mermaid
stateDiagram-v2
    [*] --> PENDING: Ingesta Webhook / CLI
    PENDING --> RISK_EVALUATED: applyRiskAssessment (LOW / MEDIUM / HIGH)
    PENDING --> REJECTED: applyRiskAssessment (CRITICAL) / reject()
    PENDING --> FAILED_DLQ: Error técnico irrecuperable
    RISK_EVALUATED --> SETTLED: settle() [Slippage OK + Liquidez OK]
    RISK_EVALUATED --> REJECTED: ExcessiveSlippage / InsufficientLiquidity
    RISK_EVALUATED --> FAILED_DLQ: Caída FX o fallo de persistencia tras reintentos
    SETTLED --> [*]
    REJECTED --> [*]
    FAILED_DLQ --> [*]
```
