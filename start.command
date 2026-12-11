#!/bin/zsh
cd "$(dirname "$0")" || exit 1
echo "=================================================="
echo "  Audio Workbench · 本地音频转录与 AI 总结工作台"
echo "=================================================="
exec /usr/bin/python3 server.py --open
