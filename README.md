# pi-statusline

Replaces the Pi footer with a configurable statusline:

```
↑12k ↓3k ↓87 tok/s 120ms cache: R40k W2k hit: 87.5% $0.123 ctx 45.2%/200k ⏱ 4:32/5m 5h 8% 7d 74%                       (main)
```

Model, thinking effort and input mode sit on the editor's bottom border:

```
──────────────────────────── claude-opus-5-5 • high · bash ──
```

- `↑` / `↓`: input / output tokens for the whole session (incl. tool, subagent and compaction usage).
- `↓ ... tok/s`: output throughput of the latest response, followed by time to first token (e.g. `↓87 tok/s 120ms`); live-estimated while streaming, exact from usage after the response. Useful for local LLMs.
- `cache:`: cache read / write tokens for the session.
- `hit:`: cache hit rate of the latest response.
- `$`: session cost.
- `ctx`: context window usage; yellow above 70%, red above 90%.
- `⏱`: prompt-cache TTL countdown, provided by [pi-cache-countdown](https://github.com/khaipnp/pi-cache-countdown) (install it separately; hidden if absent).
- `5h` / `7d`: share of the Claude subscription quota used in the 5-hour and weekly windows, from Anthropic's rate-limit response headers. Shown only when signed in with a Claude subscription; yellow at 70%, red at 90%, with a one-time warning at 90%.
- Right side: git branch. Statuses from other extensions are shown on a second line.
- Editor border: model, thinking effort (reasoning models only) and the input mode (`bash` for `!cmd`, `bash no-ctx` for `!!cmd`). Uncheck "Model & mode in editor border" in `/statusline` to show model and effort on the right of the footer instead.

### /usage

Opens an overlay with the Claude subscription windows (bar, % used, time until reset) and each task on the current branch (a prompt and the work until Pi is idle): API-equivalent cost, model turns and tokens (input + output + cache write; cache reads excluded since they re-read the same context every turn).

```
Claude subscription
  5h  ███░░░░░░░░░░░░░░░░░  13%  resets in 2h 10m
  7d  ██████████████████░░  92%  resets in 3d 5h

Tasks this session (2)  API-equiv. cost, tokens excl. cache reads
      cost turns  tokens  prompt
    $0.170     2    8.9k  Fix the TypeScript 7 LSP errors in pi-lsp
    $0.010     1     510  commit and push
    $0.180          9.5k  total
```

## Install

```bash
pi install git:github.com/khaipnp/pi-statusline
# optional, for the ⏱ TTL item
pi install git:github.com/khaipnp/pi-cache-countdown
```

Pin a release for a stable install:

```bash
pi install git:github.com/khaipnp/pi-statusline@v0.2.1
```

## Usage

Run `/statusline` to open a checklist. `Enter`/`Space` toggles an item, `Esc` closes. Unchecking **Custom statusline** restores Pi's built-in footer.

Choices are saved to `~/.pi/agent/statusline.json` (Pi's agent directory) and apply to all sessions.

## License

MIT
