# Browser control

Agents can use your own Chrome, with your logins, through the webmux extension: read a page behind a login, test a dev server, take screenshots. It works whether Chrome runs on the webmux machine or on another one.

## Risks

**Use a separate Chrome profile**, logged into only what your agents need.

- Every agent, sandboxed ones included, can use any site that browser is logged into. There is no limit per site and no approval step.
- A malicious page can trick an agent into misusing that access.
- Only **Disconnect**, in the extension's popup or the dashboard's settings, stops it.

## Setup

1. In the dashboard, open **Settings → Browser**, download the extension and unzip it.
2. In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the unzipped folder.
3. Open the dashboard in that Chrome, click the webmux icon in the toolbar, then **Connect**.

The browser reconnects by itself from then on. One browser can be connected at a time: a second one replaces the first. To update the extension, download it again over the same folder and reload it in `chrome://extensions`.

## Example

Just ask an agent for something that needs your browser. It runs scripts like this one, and so can you, from a worktree:

```bash
webmux browser status
webmux browser run <<'EOF'
const tab = await tabs.open("http://localhost:4100/login")
console.log(await tab.snapshot())      // textbox "Email" [ref=42], button "Sign in" [ref=57] …
await tab.type(42, "me@example.com")
const loaded = tab.waitFor("Page.loadEventFired")
await tab.click(57)
await loaded
await tab.screenshot("after.png")
EOF
```

Tabs open in the background, in a tab group named after the worktree's branch. They stay open when the script ends, so the next one can use them again. Chrome shows a debugging banner while a script uses a tab and for a minute after.

## Script API

A script is the body of an async function that runs in the CLI process, so in the agent's own folder and sandbox. `import()` and Bun's APIs work. It can also be a file (`webmux browser run check.js`), and stops after 60 seconds unless you pass `--timeout <seconds>`.

| Call                                                   | Does                                                                                                |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `tabs.list()`                                          | Every open tab: `id`, `url`, `title`, `active`, and `owner` (`me`, `other worktree` or `user`)      |
| `tabs.open(url)`                                       | Open a tab and wait for the page to load; throws if it fails                                        |
| `tabs.get(id)`                                         | Use a tab that is already open                                                                      |
| `tab.id`, `tab.url()`, `tab.title()`                   | About the tab                                                                                       |
| `tab.snapshot({ full })`                               | Text outline of the page, with a `ref` for each element to act on; long ones are cut without `full` |
| `tab.click(target)`                                    | Click an element, given by its ref or a CSS selector                                                |
| `tab.type(target, text)`                               | Add text at the end of a field                                                                      |
| `tab.press(key)`                                       | Press a key such as `Enter` or `Control+A`                                                          |
| `tab.eval(js)`                                         | Run a JavaScript expression in the page and return its value                                        |
| `tab.screenshot(path, { fullPage })`                   | Save a `.png`, `.jpg` or `.webp` image                                                              |
| `tab.send(method, params, { sessionId })`              | Any [DevTools protocol](https://chromedevtools.github.io/devtools-protocol/) command                |
| `tab.on(event, fn)`, `tab.waitFor(event, { timeout })` | Listen to DevTools events, or wait for one (30 seconds by default, `timeout` in milliseconds)       |
| `tab.activate()`, `tab.close()`                        | Bring the tab to the front; close it                                                                |
| `sleep(ms)`                                            | Wait                                                                                                |

`webmux help browser` has the details. Alerts and other dialogs are dismissed and reported on stderr, unless the script listens to `Page.javascriptDialogOpening`.

## When Chrome runs on another machine

`tabs.open("http://localhost:4100")` then opens port 4100 at the address you connected the dashboard from. That port must be reachable too: each one needs its own `tailscale serve` or SSH entry, see [Remote access](remote-access.md).

## Limits

- Refs and selectors don't reach inside iframes.
- Chrome does not let extensions control `chrome://` pages.
- Extensions that add their own frames to pages, as password managers do, can stop Chrome from attaching to a tab. The error says so; a separate profile avoids it.
- Animations are paused in background tabs until `tab.activate()`.
