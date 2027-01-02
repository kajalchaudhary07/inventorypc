// Minimal adapter for sharing the atomic stock transaction with the web app.
export function doc(first: any, ...segments: string[]): any {
  return segments.length === 0 ? first.doc() : first.doc(segments.join("/"));
}

export function collection(db: any, path: string): any {
  return db.collection(path);
}

export function runTransaction(db: any, callback: (transaction: any) => Promise<void>): Promise<void> {
  return db.runTransaction((transaction: any) => callback({
    get: async (ref: any) => {
      const snapshot = await transaction.get(ref);
      return { id: snapshot.id, exists: () => snapshot.exists, data: () => snapshot.data() };
    },
    set: (ref: any, data: any, options?: any) => options ? transaction.set(ref, data, options) : transaction.set(ref, data),
    update: (ref: any, data: any) => transaction.update(ref, data),
  }));
}
