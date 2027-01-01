# YouTube Summarize

This unpacked Manifest V3 extension puts a Summarize button above the related videos on a YouTube watch page. Its panel shows a TL;DR and key points (emoji, heading, one sentence), and clicking a point's timestamp seeks the player. Only the service worker calls the host's [YouTube door](../host/README.md#youtube-door).

**Install or update**, on the mini:

```bash
make youtube-extension            # build, then put the folder into ~/Applications/youtube-extension on the MacBook
make youtube-extension DELIVER=0  # build only, into packages/youtube-extension/dist/youtube-extension
```

## Load it

Load it once, in the MacBook's browser: Extensions, Developer mode, **Load unpacked**, `~/Applications/youtube-extension`. After an update, reload the extension there.

## The token

The built folder holds `config.json` with the door's address and token (git-ignored, mode 0600). Treat the folder as a secret.
