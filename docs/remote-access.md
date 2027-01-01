# Remote access

webmux has no login: anyone who can reach its port gets full access, terminals included. It therefore listens on `127.0.0.1` only. To open the dashboard from another device, put a private tunnel in front of it.

- **Tailscale:** run `tailscale serve --bg 5111` on the machine that runs webmux, then open the `https://<machine>.<tailnet>.ts.net` URL it prints. `.ts.net` names work without further setup. Never use `tailscale funnel`, which is public, and restrict who can reach the machine if you share your tailnet.
- **SSH:** run `ssh -L 5111:localhost:5111 <machine>`, then open `http://localhost:5111`.

Both cover the dashboard only: [dev server ports](ports-and-artifacts.md#dev-server-ports) need their own `tailscale serve` or `-L` entry. So do those that agents open in [your browser](browser.md).

Two environment variables change the defaults. Set them in `~/.config/webmux/.env`, then run `webmux service restart`:

| Variable               | Purpose                                                                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `WEBMUX_ALLOWED_HOSTS` | Comma-separated hostnames the dashboard may be opened at, for a custom domain or a short machine name, such as `webmux.example.com,devbox`. `localhost`, IP addresses and `*.ts.net` always work |
| `WEBMUX_HOST`          | `127.0.0.1` (default), or `0.0.0.0` to listen on every interface: only use it behind a firewall. Other addresses are refused                                                                     |

webmux refuses requests for any other hostname, and requests sent by other websites, with a `403`.
