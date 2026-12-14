#!/bin/zsh
set -euo pipefail
cd "$(dirname "$0")"
LABEL=com.jackherizsmith.reading
PLIST=~/Library/LaunchAgents/$LABEL.plist
LOGS=~/Library/Logs/reading-pipeline.log
UV=$(command -v uv)
mkdir -p ~/Library/LaunchAgents "$HOME/Library/Mobile Documents/com~apple~CloudDocs/Reading/inbox"
uv sync -q
cat > $PLIST <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$UV</string><string>run</string><string>--project</string><string>$PWD</string><string>python</string><string>$PWD/reading.py</string><string>sync</string></array>
  <key>WorkingDirectory</key><string>$PWD</string>
  <key>StartInterval</key><integer>120</integer>
  <key>RunAtLoad</key><true/>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>5</integer>
  <key>StandardOutPath</key><string>$LOGS</string>
  <key>StandardErrorPath</key><string>$LOGS</string>
</dict>
</plist>
PLIST
launchctl bootout gui/$(id -u)/$LABEL 2>/dev/null || true
launchctl bootstrap gui/$(id -u) $PLIST
echo "Installed. Logs: $LOGS"
