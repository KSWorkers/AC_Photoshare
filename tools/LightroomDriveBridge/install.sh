#!/bin/bash
set -euo pipefail
umask 077
[[ "$(uname -s)" == Darwin ]] || { printf '%s\n' 'macOSで実行してください。'; exit 1; }
src="$(cd -- "$(dirname -- "$0")" && pwd)"
home="$HOME/Library/Application Support/LightroomDriveBridge"
app="$HOME/Applications/Lightroom Drive Bridge.app"
if [[ -e "$app" ]]; then
  printf '%s\n' '同名のアプリが既にあります。上書きせず停止しました。'; exit 1
fi
python3 -c 'import sys; assert sys.version_info >= (3, 11), "Python 3.11以上が必要です"'
mkdir -p "$home" "$HOME/Applications"
chmod 700 "$home"
python3 -m venv "$home/.venv"
"$home/.venv/bin/pip" install -r "$src/requirements.txt"
cp "$src/bridge.py" "$home/bridge.py"
if [[ ! -e "$home/config.json" ]]; then
  cp "$src/config.example.json" "$home/config.json"
fi
/usr/bin/osacompile -o "$app" "$src/AlbumBridge.applescript"
printf 'Installed: %s\nConfig: %s\n' "$app" "$home/config.json"
