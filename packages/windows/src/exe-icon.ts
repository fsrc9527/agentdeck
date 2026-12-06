import koffi from "koffi";

function nativeIcons() {
  const shell = koffi.load("shell32.dll"),
    user = koffi.load("user32.dll"),
    gdi = koffi.load("gdi32.dll");
  return {
    extract: shell.func(
      "long __stdcall SHDefExtractIconW(str16 path, int index, uint32_t flags, _Out_ uintptr_t * large, uintptr_t * small, uint32_t sizes)",
    ),
    dc: gdi.func("uintptr_t __stdcall CreateCompatibleDC(uintptr_t dc)"),
    dib: gdi.func(
      "uintptr_t __stdcall CreateDIBSection(uintptr_t dc, void * info, uint32_t usage, _Out_ void ** bits, uintptr_t section, uint32_t offset)",
    ),
    select: gdi.func("uintptr_t __stdcall SelectObject(uintptr_t dc, uintptr_t object)"),
    flush: gdi.func("int __stdcall GdiFlush()"),
    deleteObject: gdi.func("int __stdcall DeleteObject(uintptr_t object)"),
    deleteDc: gdi.func("int __stdcall DeleteDC(uintptr_t dc)"),
    draw: user.func(
      "int __stdcall DrawIconEx(uintptr_t dc, int x, int y, uintptr_t icon, int width, int height, uint32_t step, uintptr_t brush, uint32_t flags)",
    ),
    destroy: user.func("int __stdcall DestroyIcon(uintptr_t icon)"),
  };
}
let api: ReturnType<typeof nativeIcons> | undefined;

/** Read the executable's own icon resource. Shell file-type icons have no place here. */
export function readExecutableIcon(path: string, size = 64) {
  if (process.platform !== "win32" || process.arch !== "x64") return;
  const windows = (api ??= nativeIcons());
  const handles = [0];
  if (windows.extract(path, 0, 0, handles, null, size) !== 0 || !handles[0]) return;
  const icon = handles[0];
  let dc = 0,
    bitmap = 0,
    previous = 0;
  try {
    dc = windows.dc(0);
    if (!dc) return;
    const info = Buffer.alloc(40);
    info.writeUInt32LE(40);
    info.writeInt32LE(size, 4);
    info.writeInt32LE(-size, 8);
    info.writeUInt16LE(1, 12);
    info.writeUInt16LE(32, 14);
    const bits = [null];
    bitmap = windows.dib(dc, info, 0, bits, 0, 0);
    if (!bitmap || !bits[0]) return;
    previous = windows.select(dc, bitmap);
    if (!previous || !windows.draw(dc, 0, 0, icon, size, size, 0, 0, 0x03)) return;
    windows.flush();
    // Decode a copy so the DIB can be released before returning. Electron's
    // sandboxed V8 heap does not accept views of external native memory.
    const buffer = Buffer.from(koffi.decode(bits[0], "uint8_t", size * size * 4));
    if (buffer.some((value, index) => index % 4 === 3 && value > 0)) return buffer;
  } finally {
    if (previous) windows.select(dc, previous);
    if (bitmap) windows.deleteObject(bitmap);
    if (dc) windows.deleteDc(dc);
    windows.destroy(icon);
  }
}
