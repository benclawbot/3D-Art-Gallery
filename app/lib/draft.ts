// Import sequentially so even a large selection only decodes one photograph at a time.
export async function importPhotos<T>(
  files: File[], slots: number, decode: (file: File, index: number) => Promise<T>,
) {
  const accepted: T[] = [];
  let invalid = 0;
  for (const [index, file] of files.entries()) {
    if (accepted.length >= slots) break;
    try {
      if (!file.type.startsWith("image/") || file.type === "image/svg+xml") throw new Error("Unsupported photograph");
      accepted.push(await decode(file, index));
    } catch {
      invalid++;
    }
  }
  return { accepted, invalid, overflow: files.length - invalid - accepted.length };
}

export type SaveStatus = "idle" | "pending" | "saved" | "failed";

// A slow transaction must never finish after a newer edit and overwrite it.
export function draftWriter<T>(write: (value: T) => Promise<void>, status: (state: SaveStatus) => void) {
  let revision = 0;
  let pending: T | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tail = Promise.resolve();
  function flush() {
    clearTimeout(timer);
    if (pending === undefined) return tail;
    const snapshot = pending;
    pending = undefined;
    const current = revision;
    tail = tail.catch(() => {}).then(() => write(snapshot));
    void tail.then(
      () => { if (revision === current) status("saved"); },
      () => { if (revision === current) status("failed"); },
    );
    return tail;
  }
  function queue(value: T, delay = 0) {
    revision++;
    pending = value;
    status("pending");
    clearTimeout(timer);
    if (delay) timer = setTimeout(flush, delay);
    else void flush();
  }
  return { queue, flush };
}

export function draftTransaction<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("stillroom-photographs", 1);
    let blocked = false;
    open.onupgradeneeded = () => open.result.createObjectStore("draft");
    open.onerror = () => reject(open.error);
    open.onblocked = () => {
      blocked = true;
      reject(new Error("Close other Stillroom tabs and retry."));
    };
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) return db.close();
      try {
        const transaction = db.transaction("draft", mode);
        const request = operation(transaction.objectStore("draft"));
        transaction.oncomplete = () => { db.close(); resolve(request.result); };
        transaction.onabort = () => { db.close(); reject(transaction.error || request.error); };
      } catch (error) {
        db.close();
        reject(error);
      }
    };
  });
}
