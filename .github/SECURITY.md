# Security

LaCrew's product promise is bounded autonomy: a compromised agent or orchestrator must not drain the treasury.

## Reporting

Please report vulnerabilities privately, by email to **security@lacrew.xyz**. GitHub private vulnerability reporting is not enabled on this repository.

Do **not** open a public issue for active fund-risk bugs.

## Scope (intended)

- Smart contracts under `contracts/src`
- Session key issuance and revocation paths in `@lacrew/orchestrator`
- Policy evaluation correctness (`IPolicyModule` stacks)

## Out of scope (for now)

- Stubs clearly marked `Mocked` or `TODO`
- Third-party wallet providers behind adapters
- Social engineering of root key holders

## Notes

A compromised root is bounded only by the other human seats, and not at all in a one-human org (see [SECURITY.md](../SECURITY.md#two-humans-what-a-compromise-of-one-actually-costs)). Prefer passkeys / hardware / multi-human roots.
