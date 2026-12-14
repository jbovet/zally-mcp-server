# Claude Code reviews an OpenAPI specification with the Zally MCP server.
#
# Needs the Docker Compose stack (docker compose up --build), VHS
# (https://github.com/charmbracelet/vhs) and Claude Code, signed in.
# From the repository root:
#
#   vhs demo/claude-code.tape
#   git checkout demo/library-api.yaml   # Claude edits it during the take
#
# Claude Code starts with only the zally server (.mcp.json), without your user
# settings and plugins, with the zally tools and file edits allowed, and
# without Bash, so the take never stops at a permission prompt. Prompt
# suggestions and spinner tips are off, to keep the screen clean.

Output demo/screenshots/claude-code.gif

Set Shell bash
Set FontSize 15
Set Width 1280
Set Height 800
Set Padding 16
Set Theme "Catppuccin Mocha"
Set TypingSpeed 45ms

Hide
Type `alias claude='claude --strict-mcp-config --mcp-config .mcp.json --setting-sources project,local --settings "{\"promptSuggestionEnabled\":false,\"spinnerTipsEnabled\":false}" --allowedTools mcp__zally__calculate_api_quality_score mcp__zally__validate_api_specification --disallowedTools Bash --permission-mode acceptEdits' && clear`
Enter
Sleep 1s
Show

Sleep 500ms
Type "claude"
Sleep 300ms
Enter
Sleep 4s

# Ctrl+L after the first letter redraws the screen: the empty prompt shows an
# animated placeholder, and without the redraw some of its letters stay behind
# in the recording
Type "S"
Sleep 300ms
Ctrl+L
Sleep 300ms
Type "core demo/library-api.yaml with zally, fix the MUST violations, then score it again. Keep the summary short."
Sleep 800ms
Enter

# A finished turn ends with "<verb> for 1m 20s · done 1:13 PM"
Wait+Screen@10m /· done \d/
Sleep 8s
