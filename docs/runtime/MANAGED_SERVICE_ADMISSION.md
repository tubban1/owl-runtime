# Managed service admission and process continuity

A managed process is authorized by the original stable owner or its private
process control capability. Output, observation, wait and interactive readback
accept that capability; a public process identifier is not an authorization.
Never put a control token in audit records or user-facing telemetry.

Single explicitly loopback-bound Python HTTP servers use a bounded service
lane. They retain a global process slot and compute credit, have separate
workspace service limits, and cannot consume the last global slot. Protective
or drain-only mode refuses new services. Compound commands, non-loopback binds,
and unrecognized development commands retain ordinary admission. This is a
resource classification, not a sandbox or permission grant. Use read workspace
mode only for services that do not need an exclusive workspace write lease.

Regression coverage: verify-service-admission.ts checks deterministic admission
and pressure; verify-service-admission-live.ts starts two real HTTP servers,
tests source updates and short commands while serving, validates owner/capability
access, and checks release. Both use isolated test state and stop only test-owned
processes. verify-process-control-capability.ts covers reconnect authorization.
