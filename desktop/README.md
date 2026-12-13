# GSRP Operations for Windows

This Electron client opens the existing GSRP CAD and Government portal in a desktop window. Live data, agency records, and documents continue to use the GSRP Cloudflare Worker and existing storage.

## Development

From this directory:

1. Run `npm install`.
2. Run `npm start` to open the hosted CAD in the desktop shell.
3. Run `npm run package:win` on Windows to produce an NSIS installer in `../dist-desktop`.

The app opens Discord sign-in in the system browser and uses a short-lived PKCE-protected handoff back to the installed app. It keeps Node.js integration disabled in the page renderer.

## Distribution

The `GSRP Windows App` GitHub workflow builds a Windows installer on pull requests and manual runs. The resulting `.exe` is uploaded as a workflow artifact. Pushing a `desktop-v*` tag also publishes a GitHub Release containing the installer.

The website remains available; this client does not make the website exclusive to the app.
