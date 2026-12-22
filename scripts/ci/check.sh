#!/bin/sh
# CI のテスト: 依存を入れて型検査と単体テスト(.github/workflows/ci.yaml から呼ぶ)。
set -eu
npm ci --no-audit --no-fund
npm run typecheck
npm test
