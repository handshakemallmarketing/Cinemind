#!/bin/bash
# The dev seed uses a fixed demo tenant and principal, so the dev session can be set here.
cd "$(dirname "$0")/../.."
export NEXT_PUBLIC_DEV_SESSION="test:00000000-0000-0000-0000-0000000000d0:00000000-0000-0000-0000-0000000000d1"
exec pnpm next dev apps/studio -p 3100 -H 127.0.0.1
