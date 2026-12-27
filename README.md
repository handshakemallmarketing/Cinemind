# Cinemind

AI filmmaking studio built around an editable, versioned film plan rather than a single prompt-to-video call.

Status: M2 development, not certified. M0/M1 and M2a have been merged; M2b-1 and CM-002 foundation remediation remain under review. No production deployment or paid provider integration is authorized. Every external generation provider remains disabled; spend cap is zero.

Engineering baseline CM-001 v1.0. Governing [CM-002 mandate](https://github.com/handshakemallmarketing/Cinemind/pull/4#issuecomment-7951050688) and [current master register](docs/registers/CM-001-MASTER-REGISTER.md). See `docs/superpowers/specs/` and the certification/defect registers before advancing milestones.

Development database reset is intentionally destructive and local-only. For a disposable development cluster, set `CINEMIND_ISOLATED_DEV=1` with both database URLs targeting the same local `cinemind_dev` database. Never use it on a production database. Real user authentication is not yet enabled.
