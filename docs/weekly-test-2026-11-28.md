# Weekly automated check — 2026-11-28

`gh` was not logged in, so the issues below were not opened on GitHub. Run `gh auth login` once and future runs will open them directly.

Note: the working tree had uncommitted PDF-to-Word changes (src/islands/PdfToWord.tsx, src/lib/docxWrite.ts, new src/lib/pdf*.ts files and others). `git pull --ff-only` said "Already up to date". Tests and the build ran against the working tree with those changes in it.

---

## Issue 1

**Title:** `astro check` fails: Uint8Array type error in src/lib/compress.ts

**Body:**

### What happens
`npx astro check` exits with 1 error (`npm test` and `npm run build` still pass):

```
src/lib/compress.ts:62:3 - error ts(2322): Type 'Uint8Array<ArrayBufferLike>' is not assignable to type 'Uint8Array<ArrayBuffer>'.
  Type 'ArrayBufferLike' is not assignable to type 'ArrayBuffer'.
    Type 'SharedArrayBuffer' is missing the following properties from type 'ArrayBuffer': resizable, resize, detached, transfer, transferToFixedLength

62   original = (await preparePdfBytes(original, file.name)).bytes;
```

`original` is declared as `new Uint8Array(await file.arrayBuffer())`, so TypeScript infers it as `Uint8Array<ArrayBuffer>`. `preparePdfBytes(...).bytes` returns `Uint8Array<ArrayBufferLike>`, which can't be assigned to it. This line came in with commit 65a6922 ("Let tools open owner-restricted PDFs…").

### Steps to reproduce
1. `npm ci`
2. `npx astro check`

### Expected
0 errors. For example, annotate `let original: Uint8Array = …`, or have `preparePdfBytes` return `Uint8Array<ArrayBuffer>`.

### Where
src/lib/compress.ts:62 (Compress PDF tool)

Found by weekly automated check on 2026-11-28.
