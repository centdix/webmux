/** Memoised dynamic import of a module's default export: concurrent calls share
 *  one request, and a failed load is retried on the next call. */
export function lazyDefault<T>(importer: () => Promise<{ default: T }>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    pending ??= importer().then(
      (module) => module.default,
      (err: unknown) => {
        pending = null;
        throw err;
      },
    );
    return pending;
  };
}
