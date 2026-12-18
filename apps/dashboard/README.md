# Connector Console (`apps/dashboard`)

Developer & Ops Portal (9 screens) deployed independently on Vercel (ADR-005).
- Full Next.js implementation is scheduled for **Phase 7**.
- `/admin` portal is strictly isolated to `SysAdmin` sessions (`DEC-012`, `OQ-12`).
- Never runs `next build` on the Oracle Cloud 1 GB RAM VM.
