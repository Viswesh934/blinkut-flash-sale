# AGENTS.md — Blinkut Learning & Engineering Rules

## Core Collaboration Rule: Learning-First Pace
This repository is built at a **learning pace**, not a speedrun. Every agent working in this workspace MUST follow these rules:

1. **No Silent Code Dumps:** Do not generate large multi-file implementations all at once without walking through them. Build one logical piece or module at a time.
2. **Explain Before & After Every Step:**
   - **Before building:** Explain *what* we are creating, *why* this pattern is used (e.g., why `TransactWriteItems` + Outbox avoids dual writes, why SQS FIFO uses `MessageGroupId`, how Terraform wires IAM/resources), and what trade-offs it has at 10x scale.
   - **After building / running:** Explain *what just happened*, walk through the key lines/concepts in the file or output, and show how it connects to the rest of the architecture.
3. **Interactive Checkpoints:** Pause after each meaningful step so the user can read the code, run `terraform plan` or tests, and ask questions before moving to the next step.
4. **Walkthrough Readiness:** Connect implementation details to the evaluation walkthrough topics:
   - Consistency model (strong consistency in Inventory vs. eventual consistency in Catalog CQRS)
   - Hardest concurrency race condition & how we solved it
   - Choice of event backbone (DynamoDB Streams + SQS FIFO + DLQ)
   - What breaks first at 10x scale and how to evolve it

---

## Environment & Safety Guardrails
- **AWS Profile Isolation:** ALWAYS use the dedicated `blinkut` AWS profile (`ap-south-1`). Never deploy using any other profile.
- **IaC Tool:** Use **Terraform** (`infra/`) with TypeScript Lambda handlers bundled via `esbuild`.
- **Secrets Hygiene:** NEVER commit `.env`, `*.tfvars`, or `*.tfstate` to Git. Keep all secrets in `.env` or gitignored `.tfvars`.
- **Test-Hook Contracts:** Never alter the exact paths, payloads, status codes, or header formats required by the evaluator (`POST /api/eval/setup`, `GET /api/stores/:storeId/products`, `POST /api/cart/reserve`, `POST /api/checkout`, `POST /api/payments/webhook`, `GET /api/orders/:id`).
