import koffi from "koffi";

export interface ProcessJob {
  assign(pid: number): void;
  close(): void;
}

export function createProcessJob(): ProcessJob {
  if (process.platform !== "win32") return { assign() {}, close() {} };
  const library = koffi.load("kernel32.dll");
  const create = library.func("void* __stdcall CreateJobObjectW(void* attributes, void* name)");
  const setInformation = library.func(
    "int __stdcall SetInformationJobObject(void* job, int informationClass, void* information, uint32_t length)",
  );
  const openProcess = library.func(
    "void* __stdcall OpenProcess(uint32_t access, int inherit, uint32_t processId)",
  );
  const assign = library.func("int __stdcall AssignProcessToJobObject(void* job, void* process)");
  const close = library.func("int __stdcall CloseHandle(void* handle)");
  const error = library.func("uint32_t __stdcall GetLastError()");
  const job = create(null, null);
  if (!job) throw new Error(`CreateJobObjectW failed (${error()}).`);
  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on the Windows x64 target.
  // BasicLimitInformation.LimitFlags is a DWORD at byte offset 16.
  const limits = Buffer.alloc(144);
  const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
  limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
  if (!setInformation(job, 9, limits, limits.length)) {
    const code = error();
    close(job);
    throw new Error(`SetInformationJobObject failed (${code}).`);
  }
  let closed = false;
  return {
    assign(pid) {
      if (closed) throw new Error("The process job is already closed.");
      const PROCESS_SET_QUOTA = 0x100;
      const PROCESS_TERMINATE = 0x1;
      const handle = openProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
      if (!handle) throw new Error(`OpenProcess failed (${error()}).`);
      try {
        if (!assign(job, handle)) throw new Error(`AssignProcessToJobObject failed (${error()}).`);
      } finally {
        close(handle);
      }
    },
    close() {
      if (!closed) {
        closed = true;
        close(job);
      }
    },
  };
}
