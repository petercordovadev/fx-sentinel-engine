# `fx-sentinel-engine`

Motor institucional de ingesta de webhooks FX, protección contra volatilidad cambiaria (*slippage protection*), evaluación de riesgo asistida por LLM (Gemini / Claude) y registro contable inmutable, construido en **Node.js ESM puro con cero dependencias de runtime**.

---

## Características Clave de Ingeniería

- **Tipado Estricto sin Compilación (`JSDoc` + `checkJs: true` + `strict: true`)**: contratos verificables estáticamente mediante `jsconfig.json` sin paso de transpilación en producción.
- **Arquitectura Hexagonal (Ports & Adapters)**: núcleo de dominio 100% puro desacoplado de SQLite, HTTP, LLMs y CLI.
- **Aritmética Financiera Exacta (`BigInt` + Banker's Rounding)**: el Value Object `Money` elimina los errores IEEE-754 (`0.1 + 0.2`) y aplica Redondeo Bancario (*Round Half-to-Even*) en conversiones FX.
- **Resiliencia desde Cero**:
  - **Idempotencia en Doble Capa**: índice `UNIQUE` en base de datos + mapa *single-flight* en memoria para colapsar webhooks simultáneos idénticos.
  - **Circuit Breaker de 3 estados (`CLOSED` / `OPEN` / `HALF_OPEN`)**: independiente para IA y FX, con degradación elegante a motor heurístico determinista si el proveedor LLM cae.
  - **Exponential Backoff + Full Jitter**: previene el efecto *Thundering Herd* y soporta cancelación vía `AbortSignal`.
  - **Worker Pool acotado**: semáforo FIFO con contrapresión (`QueueOverflowError`) y `drain()`.
  - **Dead Letter Queue (DLQ)**: persistencia de fallos técnicos irrecuperables con payload, `correlationId` y *stack trace* + reprocesamiento desde CLI.
- **Seguridad y Operación**:
  - Verificación **HMAC-SHA256** en tiempo constante (`crypto.timingSafeEqual`) y ventana anti-replay (`X-Sentinel-Timestamp`).
  - **Logs JSON estructurados** con trazabilidad distribuida automática mediante `AsyncLocalStorage`.
  - **Persistencia Transaccional**: SQLite nativo (`node:sqlite` en modo WAL) + fallback atómico en disco (`write -> fsync -> rename`).
  - **Graceful Shutdown**: drenado limpio de conexiones HTTP, workers y SQLite ante `SIGINT`/`SIGTERM`.

---

## Arquitectura Hexagonal y Flujo de Liquidación

```mermaid
flowchart TD
    subgraph Interfaces["Interfaces (Driving Adapters)"]
        HTTP["WebhookServer (node:http + HMAC-SHA256)"]
        CLI["CLI Administrativa (bin/sentinel.js)"]
    end

    subgraph Application["Capa de Aplicación (Casos de Uso + Puertos)"]
        PSU["ProcessSettlementUseCase"]
        ESU["EvaluateSlippageUseCase"]
        WP["WorkerPool (Concurrencia Acotada)"]
        CB_AI["CircuitBreaker + Retry (IA)"]
        CB_FX["CircuitBreaker + Retry (FX)"]
    end

    subgraph Domain["Capa de Dominio (Núcleo Puro sin I/O)"]
        TX["Transaction (FSM + Audit Trail)"]
        LP["LiquidityPool (Reserve/Commit/Release)"]
        SP["SlippagePolicy (bps + Hedge Buffer)"]
        VO["Value Objects: Money (BigInt), CurrencyPair, IdempotencyKey"]
        RA["RiskAssessment"]
    end

    subgraph Infrastructure["Infraestructura (Driven Adapters)"]
        SQLITE["SqliteLedgerStore (node:sqlite WAL)"]
        JSON["JsonLedgerStore (Atomic Write-Then-Rename)"]
        LLM["LlmRiskAdapter (Gemini / Claude / Simulated)"]
        FX["FxRateAdapter (HTTP / Simulated Desk)"]
        LOG["StructuredLogger + AsyncLocalStorage"]
    end

    HTTP --> PSU
    HTTP --> ESU
    CLI --> PSU
    CLI --> ESU

    PSU --> WP
    PSU --> CB_AI --> LLM
    PSU --> CB_FX --> FX
    PSU --> Domain
    ESU --> SP

    PSU --> SQLITE
    SQLITE -. "Fallback Automático" .-> JSON
    PSU -. "correlationId automático" .-> LOG
```

### Secuencia de un Webhook Financiero

```mermaid
sequenceDiagram
    autonumber
    participant Client as Emisor de Webhook
    participant Server as WebhookServer (HMAC)
    participant UseCase as ProcessSettlementUseCase
    participant AI as LLM Risk (CircuitBreaker)
    participant FX as FX Feed (CircuitBreaker)
    participant Pool as LiquidityPool (Lock)
    participant DB as SQLite Ledger / DLQ

    Client->>Server: POST /webhooks/settlement + X-Sentinel-Signature + X-Idempotency-Key
    Server->>Server: verifyWebhookSignature (timingSafeEqual)
    Server->>UseCase: execute(command) dentro de AsyncLocalStorage(correlationId)
    UseCase->>DB: findByIdempotencyKey() + single-flight check
    alt Duplicado
        UseCase-->>Server: 200 OK (deduplicated: true)
    else Nuevo
        UseCase->>AI: evaluateRisk() [Retry + CircuitBreaker]
        Note over UseCase,AI: Si CircuitBreaker OPEN -> Fallback Heurístico
        UseCase->>FX: getLiveRate() [Retry + CircuitBreaker]
        UseCase->>UseCase: SlippagePolicy.assertWithinLimits()
        alt Slippage Excesivo o Riesgo CRITICAL
            UseCase->>DB: save(REJECTED)
            UseCase-->>Server: 200 OK (status: REJECTED)
        else Aprobado / Con Hedge
            UseCase->>Pool: reserve(executedOutput + hedgeBuffer)
            UseCase->>DB: save(SETTLED)
            UseCase->>Pool: commitReservation()
            Note over UseCase,Pool: Si save() falla -> releaseReservation() + FAILED_DLQ
            UseCase-->>Server: 201 Created (status: SETTLED)
        end
    end
```

---

## Inicio Rápido

### Requisitos
- **Node.js `>= 22.0.0`** (para `node:test`, `node:sqlite`, `AbortSignal.any`, `AsyncLocalStorage`).

### 1. Ejecutar la Suite de Pruebas Nativa

```bash
# Suite completa (Dominio + Aplicación/Resiliencia + Integración E2E)
npm test

# Por capas individuales
npm run test:domain
npm run test:application
npm run test:integration
```

### 2. Verificación Estática de Tipos (`JSDoc + checkJs`)

```bash
# Instala únicamente devDependencies (typescript + @types/node); 0 dependencias en runtime
npm install
npm run typecheck
```

### 3. Arrancar el Microservicio Localmente

```bash
cp .env.example .env
npm start
```

### 4. Probar un Webhook Firmado con HMAC-SHA256

Genera la firma válida usando la CLI incluida y envía el webhook:

```bash
PAYLOAD='{"pair":"USD/EUR","amount":"1000.00","expectedRate":0.92,"metadata":{"client":"acme-corp"}}'

# 1. Calcular firma HMAC-SHA256
SIG=$(node bin/sentinel.js sign --payload "$PAYLOAD" | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.signature)")

# 2. Enviar webhook con clave de idempotencia y trazabilidad
curl -s -X POST http://127.0.0.1:3000/webhooks/settlement \
  -H "Content-Type: application/json" \
  -H "X-Idempotency-Key: wh_demo_0001" \
  -H "X-Correlation-Id: corr-demo-001" \
  -H "X-Sentinel-Signature: $SIG" \
  -d "$PAYLOAD" | jq .
```

Repite el mismo `curl` con la misma `X-Idempotency-Key`: recibirás `200 OK` con `"deduplicated": true` sin volver a debitar liquidez.

---

## CLI Administrativa (`bin/sentinel.js`)

```bash
# Auditoría completa (ledger por estado, liquidez por divisa y DLQ pendiente)
node bin/sentinel.js audit

# Simulación de slippage y cálculo de hedge buffer
node bin/sentinel.js simulate --pair USD/EUR --amount 10000 --expected 1.00 --executed 0.9965

# Liquidación manual desde terminal
node bin/sentinel.js settle --pair USD/EUR --amount 500.00 --expected 0.92

# Inspección y reprocesamiento de la Dead Letter Queue (DLQ)
node bin/sentinel.js dlq list
node bin/sentinel.js dlq replay
```

---

## Despliegue en Producción con Docker

```bash
# Construye imagen multi-stage (ejecuta npm test en build, usuario no-root en runtime)
docker compose up --build -d

# Verificar salud y métricas de Circuit Breakers / WorkerPool
curl -s http://127.0.0.1:3000/health | jq .

# Apagado limpio (dispara SIGTERM -> Graceful Shutdown)
docker compose down
```

---

## Documentación de Decisiones de Arquitectura

Consulta [ARCHITECTURE.md](./ARCHITECTURE.md) para los **ADRs (*Architecture Decision Records*)** detallados sobre cada decisión técnica y trade-off del motor.
