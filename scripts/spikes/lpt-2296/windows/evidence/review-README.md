# LPT-2296 native floating-window spike: screenshots

Native 1:1 client captures (1920x1290 px = 1280x860 DIP at 144 DPI, no scaling, no crop) from the real Herdr App on ZinPC, private desktop.
App build: herdr-app 0.1.20-fork.172.1 (sha256 1125B58B56C6470E…9B07), mod `ask-window-spike` (scripts/spikes/lpt-2296/windows in pi-stereo-view, branch lpt-2296-ask-spike). The mock form is the dock form; the bar at the bottom is the separate composer pane. The "Updated to …" toast at the bottom right is the App's own update toast.
Mockup reference: pierdr mockups/ask-user-styles (F "Mix"): window rules in windows-findings.md; no browser was launched, comparison is against the F window rules, not pixels.

| File | What | Theme | Placement | App build |
|---|---|---|---|---|
| paper-wide-open.png | Answer + Context windows opened at their auto position (window over/beside the dock form; Context under Answer) | Paper (light) | Activity wide (520 DIP) | 0.1.20-fork.172.1 |
| paper-wide-edge.png | Answer window dragged by its title to the right/bottom edge: crosses the pane and the composer, pulled back inside the app window on drop (no part outside) | Paper (light) | Activity wide (520 DIP) | 0.1.20-fork.172.1 |
| paper-wide-resized.png | Answer window enlarged through its NW grip (eight-grip resize, swap workaround); window over form + composer | Paper (light) | Activity wide (520 DIP) | 0.1.20-fork.172.1 |
| paper-wide-shrunk.png | App window shrunk to 1378x989 px client (918x659 DIP): both windows clamped inside | Paper (light) | Activity wide (520 DIP) | 0.1.20-fork.172.1 |
| paper-280-open.png | Answer + Context windows opened at their auto position (window over/beside the dock form; Context under Answer) | Paper (light) | Activity narrow (280 DIP) | 0.1.20-fork.172.1 |
| paper-280-edge.png | Answer window dragged by its title to the right/bottom edge: crosses the pane and the composer, pulled back inside the app window on drop (no part outside) | Paper (light) | Activity narrow (280 DIP) | 0.1.20-fork.172.1 |
| paper-280-resized.png | Answer window enlarged through its NW grip (eight-grip resize, swap workaround); window over form + composer | Paper (light) | Activity narrow (280 DIP) | 0.1.20-fork.172.1 |
| paper-280-shrunk.png | App window shrunk to 1378x989 px client (918x659 DIP): both windows clamped inside | Paper (light) | Activity narrow (280 DIP) | 0.1.20-fork.172.1 |
| paper-hidden-open.png | Answer + Context windows opened at their auto position (window over/beside the dock form; Context under Answer) | Paper (light) | Activity hidden (form in Chat) | 0.1.20-fork.172.1 |
| paper-hidden-edge.png | Answer window dragged by its title to the right/bottom edge: crosses the pane and the composer, pulled back inside the app window on drop (no part outside) | Paper (light) | Activity hidden (form in Chat) | 0.1.20-fork.172.1 |
| paper-hidden-resized.png | Answer window enlarged through its NW grip (eight-grip resize, swap workaround); window over form + composer | Paper (light) | Activity hidden (form in Chat) | 0.1.20-fork.172.1 |
| paper-hidden-shrunk.png | App window shrunk to 1378x989 px client (918x659 DIP): both windows clamped inside | Paper (light) | Activity hidden (form in Chat) | 0.1.20-fork.172.1 |
| ink-wide-open.png | Answer + Context windows opened at their auto position (window over/beside the dock form; Context under Answer) | Ink (dark) | Activity wide (520 DIP) | 0.1.20-fork.172.1 |
| ink-wide-edge.png | Answer window dragged by its title to the right/bottom edge: crosses the pane and the composer, pulled back inside the app window on drop (no part outside) | Ink (dark) | Activity wide (520 DIP) | 0.1.20-fork.172.1 |
| ink-wide-resized.png | Answer window enlarged through its NW grip (eight-grip resize, swap workaround); window over form + composer | Ink (dark) | Activity wide (520 DIP) | 0.1.20-fork.172.1 |
| ink-wide-shrunk.png | App window shrunk to 1378x989 px client (918x659 DIP): both windows clamped inside | Ink (dark) | Activity wide (520 DIP) | 0.1.20-fork.172.1 |
| ink-280-open.png | Answer + Context windows opened at their auto position (window over/beside the dock form; Context under Answer) | Ink (dark) | Activity narrow (280 DIP) | 0.1.20-fork.172.1 |
| ink-280-edge.png | Answer window dragged by its title to the right/bottom edge: crosses the pane and the composer, pulled back inside the app window on drop (no part outside) | Ink (dark) | Activity narrow (280 DIP) | 0.1.20-fork.172.1 |
| ink-280-resized.png | Answer window enlarged through its NW grip (eight-grip resize, swap workaround); window over form + composer | Ink (dark) | Activity narrow (280 DIP) | 0.1.20-fork.172.1 |
| ink-280-shrunk.png | App window shrunk to 1378x989 px client (918x659 DIP): both windows clamped inside | Ink (dark) | Activity narrow (280 DIP) | 0.1.20-fork.172.1 |
| ink-hidden-open.png | Answer + Context windows opened at their auto position (window over/beside the dock form; Context under Answer) | Ink (dark) | Activity hidden (form in Chat) | 0.1.20-fork.172.1 |
| ink-hidden-edge.png | Answer window dragged by its title to the right/bottom edge: crosses the pane and the composer, pulled back inside the app window on drop (no part outside) | Ink (dark) | Activity hidden (form in Chat) | 0.1.20-fork.172.1 |
| ink-hidden-resized.png | Answer window enlarged through its NW grip (eight-grip resize, swap workaround); window over form + composer | Ink (dark) | Activity hidden (form in Chat) | 0.1.20-fork.172.1 |
| ink-hidden-shrunk.png | App window shrunk to 1378x989 px client (918x659 DIP): both windows clamped inside | Ink (dark) | Activity hidden (form in Chat) | 0.1.20-fork.172.1 |
| paper-zorder-context-raised.png | Context window pressed after Answer was dragged over half of it: Context is now on top (last touched wins) | Paper | Activity wide | 0.1.20-fork.172.1 |
