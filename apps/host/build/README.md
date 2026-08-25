# App icon

`electron-builder.yml` points `win.icon` at `icon.ico` in this directory, and
`directories.buildResources` is this directory, so electron-builder also finds
it by convention. **The build fails if `icon.ico` is missing**, which is why
`.gitignore`'s blanket `build/` rule has an explicit exception for this path —
it holds source assets, not build output.

## Provenance

The artwork is **ours**. `make-mark.py` draws it from scratch — a bow and arrow
in the saffron the rest of the app already uses, on a deep navy tile. Nothing
here is traced, downloaded or derived from third-party art, so shipping it
inside a product that is sold carries no licensing question.

That is deliberate. An earlier version of this icon used a found illustration,
which is fine on your own machine and a liability once it is embedded in a
paid installer on a public download page.

## Regenerating

Two steps, because the drawing and the packaging are separate concerns:

```bash
python build/make-mark.py build/icon-src.png     # draw the 1024px artwork
python build/make-icon.py build/icon-src.png build/icon.ico   # pack every size
```

Both need Pillow (`pip install pillow`). Run them from `apps/host`.

To change the art, edit `make-mark.py` — not `icon-src.png`, which is generated
and will be overwritten.

`make-icon.py` is general: hand it any image and it pads a non-square source to
square using a colour sampled from its own border, then writes every size
Windows actually asks for (16, 20, 24, 32, 40, 48, 64, 96, 128, 256). Because
the source is now 1024px, every one of those is a clean downscale — the previous
177px source meant the 256 layer was a sharpened upscale.

## Design constraints worth keeping

- **16×16 is the real test.** It is the tray and taskbar size, and detail turns
  to mud there. The mark is two shapes and nothing else for that reason.
- Fletching was tried and removed: angled strokes at the nock end read as a
  second arrowhead once scaled down, turning the mark into a double-headed
  arrow at 32px and below.
- Check any change at every size before committing, not just at 256.

## What this icon does NOT cover

- **The tray icon** is generated in code (`main/index.ts`, `createTray`) as a
  plain filled dot — a detailed illustration is unreadable at 16×16.
- **The dev taskbar icon.** Running unpackaged (`npx electron apps/host`) shows
  Electron's own icon, because the window inherits the icon of the executable
  that launched it. The packaged app shows this one.
