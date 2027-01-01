# Arc — Unified AI Workspace

A distraction-free Electron desktop workspace that brings all your AI tools, Chrome profiles, local documents, and private Tor browsing into one unified window with isolated persistent sessions.

## Features

- **Isolated Chrome Profile Workspaces**: Discovers your local Chrome profiles (`Default`, `Profile 1`, etc.) and isolates each workspace's cookies and storage (`persist:arc-*`) so multiple accounts (e.g., institutional vs. personal) stay logged in simultaneously without signing each other out.
- **Anonymous / Private Tab with Tor**: Ephemeral in-memory sessions (`arc-ephemeral-*`) opening `https://start.duckduckgo.com/` with zero saved history or cookies, optional background `tor.exe` routing (`socks5://127.0.0.1:9050`), live 3-hop circuit viewer, and one-click **New Circuit** shuffling.
- **Full-Width Workspace & Sub-Tabs**: Collapsible/resizable left sidebar for purpose-named tabs (double-click for Rename / Icon / Delete, drag-and-drop to reorder) and a shrink-to-fit top sub-tab bar.
- **Drag & Drop Everything**:
  - Drop links or files onto the **left panel** to open them in a new `Default` workspace.
  - Drop links or files onto the **right panel** to add a sub-tab in the active workspace.
  - Drop `.ppt` / `.pptx` files to convert them automatically to PDF in the background via PowerPoint (`ppSaveAsPDF`) and view them directly inside Arc.
  - Drag files directly onto AI chats (ChatGPT, Gemini, Claude) to upload.
- **3D Sticky Notes per Sub-Tab**: Draggable, resizable orange 3D sticky notes scoped per sub-tab with circular checkboxes, important markers, inline editing, deletion, scroll indicators, and persistent storage across restarts.
- **Circle to Search & Text Selection Menu**: Drag-select any region on screen to capture and auto-paste into Google Lens, or select text on web pages for instant **Search** / **Copy**.
- **Built-in AdBlocker & Chrome Extensions**: Network-level + cosmetic ad blocking (with YouTube auto-skipper) and per-profile unpacked Chrome extension loading with popup UI support in **Settings**.
- **Full-Screen Mode & Session Restore**: Automatic full-screen override for HTML5 full-screen apps/videos, customizable full-screen toggle, and full persistence of active workspaces, sub-tabs, navigated URLs, sidebar width, and shortcuts.

## Default Keyboard Shortcuts

All shortcuts are customizable under **Settings → Keyboard Shortcuts**:

| Action | Default Shortcut |
| --- | --- |
| Toggle Sidebar | `Ctrl+B` |
| New Tab / Profile | `Ctrl+N` |
| Search Screen (Google Lens) | `Ctrl+L` |
| Open Settings | `Ctrl+S` |
| Toggle Sticky Note | `Ctrl+M` |
| Toggle Full Screen | `Ctrl+Shift+F` |
| Next / Previous Tab | `Shift+ArrowDown` / `Shift+ArrowUp` |
| Next / Previous Sub-Tab | `Shift+ArrowRight` / `Shift+ArrowLeft` |

## Getting Started

```powershell
# Install dependencies
npm install

# Run in development mode
npm start
```

### Packaging (`Arc.exe`)

```powershell
npx --yes electron-packager . Arc --platform=win32 --arch=x64 --out=dist --icon="assest/arc icon.ico" --overwrite
```
