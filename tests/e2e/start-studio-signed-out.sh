#!/bin/bash
# A second studio with no development session, so it behaves as it will for a real person: signed out until the server says otherwise.
# It has its own build folder so it can run beside the first.
cd "$(dirname "$0")/../.."
unset NEXT_PUBLIC_DEV_SESSION
export STUDIO_DIST_DIR=".next-signed-out"
exec pnpm next dev apps/studio -p 3101 -H 127.0.0.1
