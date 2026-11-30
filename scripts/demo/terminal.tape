# The terminal half of the README demo: ada, with bdx. record.mjs fills in __OUT__,
# __INCIDENT__, and __TASK__, and inspector.mjs waits for each step on the board.
Output "__OUT__/terminal.mp4"

Set Shell "bash"
Set FontFamily "Menlo, JetBrains Mono, monospace"
Set FontSize 23
Set Width 980
Set Height 1020
Set Padding 40
Set Framerate 30
Set TypingSpeed 45ms
Set CursorBlink false
Set Theme { "name": "board", "black": "#0a0a0a", "red": "#ff6b6b", "green": "#8ce99a", "yellow": "#ffd43b", "blue": "#74c0fc", "magenta": "#d0bfff", "cyan": "#99e9f2", "white": "#e5e5e5", "brightBlack": "#737373", "brightRed": "#ff8787", "brightGreen": "#b2f2bb", "brightYellow": "#ffe066", "brightBlue": "#a5d8ff", "brightMagenta": "#e5dbff", "brightCyan": "#c5f6fa", "brightWhite": "#ffffff", "background": "#0a0a0a", "foreground": "#e5e5e5", "selection": "#262626", "cursor": "#e5e5e5" }

# The first frame shown is the moment `stamp` writes: record.mjs aligns the inspector to it.
Hide
Type "source '__OUT__/rc.sh'"
Enter
Sleep 800ms
Type "stamp > '__OUT__/terminal-start'; clear"
Enter
Sleep 150ms
Show

Sleep 1s
Type "bdx tasks"
Sleep 300ms
Enter
Sleep 2.2s

Type 'bdx post deploys "web 1.43.0 is live in prod"'
Sleep 400ms
Enter
Sleep 3s

Type 'bdx post __INCIDENT__ "fixed: retries keep the key now" --as claude'
Sleep 400ms
Enter
Sleep 6s

Type "bdx tasks claim __TASK__"
Sleep 400ms
Enter
Sleep 3s

Type 'bdx tasks complete __TASK__ "added test/retry.test.ts"'
Sleep 400ms
Enter
Sleep 1s
Type "bdx tasks"
Sleep 300ms
Enter
Sleep 2.2s

# Blocks until bea replies from the inspector.
Type "bdx wait errors-www"
Sleep 400ms
Enter
Sleep 14s
