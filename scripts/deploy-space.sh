#!/usr/bin/env bash
# Deploy SheetLens v2 directly to a Hugging Face Space or ModelScope Studio (Docker SDK).
#
# Usage:
#   ./scripts/deploy-space.sh huggingface https://huggingface.co/spaces/<user>/sheetlens
#   ./scripts/deploy-space.sh modelscope  https://www.modelscope.cn/studios/<user>/sheetlens.git

set -euo pipefail

PLATFORM="${1:-}"
REMOTE_URL="${2:-}"

if [[ "$PLATFORM" != "huggingface" && "$PLATFORM" != "modelscope" ]] || [[ -z "$REMOTE_URL" ]]; then
  echo "Usage: $0 <huggingface|modelscope> <space-git-url>"
  exit 1
fi

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "[SheetLens Deploy] Preparing clean Docker bundle for ${PLATFORM}..."
git -C "$REPO_ROOT" archive --format=tar HEAD | tar -x -C "$TMP_DIR"

# Overlay the platform-specific Space YAML frontmatter README.md
cp "$REPO_ROOT/deploy/${PLATFORM}/README.md" "$TMP_DIR/README.md"

cd "$TMP_DIR"
git init -q
git checkout -b main -q
git add -A
git commit -q -m "deploy(sheetlens): sync v2.0.0 Docker Space for ${PLATFORM}"
git remote add space "$REMOTE_URL"

echo "[SheetLens Deploy] Pushing to ${REMOTE_URL}..."
git push --force space main
echo "[SheetLens Deploy] Done! Monitor build logs in your ${PLATFORM} Space dashboard."
