# App icon

`electron-builder.yml` points `win.icon` at `icon.ico` in this directory, and
`directories.buildResources` is this directory, so electron-builder also finds
it by convention. **The build fails if `icon.ico` is missing**, which is why
`.gitignore`'s blanket `build/` rule has an explicit exception for this path —
it holds source assets, not build output.

## Regenerating

`icon.ico` is generated from `icon-src.png`. If the artwork changes, replace the
source and re-run:

```bash
python build/make-icon.py build/icon-src.png build/icon.ico
```

Needs Pillow (`pip install pillow`). The script pads a non-square source to
square using a colour sampled from its own border — rather than cropping, which
would cut off either the figure or the caption — and writes every size Windows
actually asks for (16, 20, 24, 32, 40, 48, 64, 96, 128, 256).

## A note on the current source

`icon-src.png` is only 177×180, so the 256×256 layer is an upscale with a light
unsharp mask rather than real detail. That layer is what the installer, the
desktop shortcut and Explorer's large-icon view show, so it is the one worth
improving: a source of 256×256 or larger would make it genuinely sharp. The
small sizes are downscales and are unaffected.

## What this icon does NOT cover

- **The tray icon** is generated in code (`main/index.ts`, `createTray`) as a
  plain filled dot. That is deliberate: at 16×16 a detailed illustration turns
  to mud, while a solid shape stays readable at a glance.
- **The dev taskbar icon.** Running unpackaged (`npx electron apps/host`) shows
  Electron's own icon, because the window inherits the icon of the executable
  that launched it. The packaged app shows this one.
