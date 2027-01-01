# Arc — Unified AI Workspace

Arc is a distraction-free Electron desktop workspace that brings all your AI tools, browser profiles, local documents, and private Tor browsing into a single unified window with isolated persistent sessions.

## Why This?

Working across multiple AI accounts (such as an institutional ChatGPT account, a personal Gemini account, and a separate account for image generation) normally requires juggling multiple Chrome profiles, windows, and scattered tabs. Signing into one account often interferes with another, and switching contexts breaks focus.

Arc solves this by giving each profile or purpose its own isolated session partition inside one clean workspace—keeping accounts signed in side by side, preserving every active tab and conversation across restarts, and removing traditional browser clutter.

## Features

- **Isolated Profile Sessions**: Discovers local Chrome profiles (`Default`, `Profile 1`, etc.) and isolates cookies and storage per profile (`persist:arc-*`) so multiple accounts stay logged in simultaneously without signing each other out.
- **Purpose-Based Workspaces & Sub-Tabs**: Collapsible and resizable left sidebar with double-click Rename / Icon / Delete actions, drag-and-drop reordering, and a shrink-to-fit top sub-tab bar with per-workspace active tab memory.
- **Anonymous Private Tab with Tor**: Ephemeral in-memory sessions (`arc-ephemeral-*`) opening DuckDuckGo with zero saved cookies or history, automated background `tor.exe` SOCKS5 routing, live 3-hop circuit inspection, and one-click circuit shuffling.
- **Drag & Drop Workflows**: Drop links or files onto the left panel to open a new workspace, onto the right panel to add a sub-tab, or directly onto AI chats to upload; `.ppt` / `.pptx` files automatically convert to PDF in the background via PowerPoint for native viewing.
- **3D Sticky Notes per Sub-Tab**: Draggable, resizable orange 3D sticky notes scoped to each sub-tab with circular checkboxes, importance markers, inline editing, deletion, scroll indicators, and persistent state across restarts.
- **Circle to Search & Text Selection Actions**: Drag-select any screen region to capture and auto-paste into Google Lens, or highlight text on pages for instant **Search** or **Copy**.
- **Built-in AdBlocker & Chrome Extensions**: Network-level and cosmetic ad blocking (with YouTube ad auto-skip) plus per-profile unpacked Chrome extension loading with popup UI support.
- **Full-Screen Override & Session Persistence**: Full-screen view hides Arc's chrome for distraction-free work and automatically restores navigated URLs, active tabs, sticky notes, sidebar width, and preferences on reopen.

## Architecture

Arc is built on **Electron** with strict process isolation between the main process, preload bridge, and renderer UI:

```text
Arc (Electron Desktop App)
├── main.js (Main Process)
│   ├── Single-instance lock & Chromium cache/lifecycle management
│   ├── Chrome profile & extension scanner (%LOCALAPPDATA%\Google\Chrome\User Data)
│   ├── Isolated session partitions (persist:arc-* & in-memory arc-ephemeral-*)
│   ├── Built-in webRequest AdBlocker & PowerPoint COM PPT-to-PDF converter
│   ├── Background tor.exe process manager & ControlPort (9051) circuit controller
│   └── Application Menu / input shortcut routing, screen capture & full-screen handlers
│
├── preload.js (Context-Isolated IPC Bridge)
│   └── Exposes narrow arcAPI methods via contextBridge (config, profiles, extensions, Tor, PPT, screen capture)
│
├── index.html & styles.css (Workspace Shell)
│   ├── Collapsible/resizable sidebar, profile card modal & drag-and-drop zones
│   ├── Topbar navigation, shrink-to-fit sub-tab strip & Settings page
│   └── Full-bleed <webview> container & 3D sticky note styling
│
└── renderer.js (Workspace State & UI Controller)
    ├── Manages workspaces, per-workspace active sub-tabs, URL sync & synchronous exit flush
    ├── Renders isolated <webview> instances, selection popup & Circle-to-Search overlay
    └── Drives Settings (shortcut customizer, extensions, Tor proxy) & per-tab sticky notes
```
