import { Store } from "@yuki/host-core/store";

export abstract class CatalogProjection extends Store {
  abstract onCatalogRollback(file: string, restore: () => void): void;
  abstract commitCatalog<T>(change: () => T): Promise<T>;
}

/** The legacy store commits synchronously. Blood must acknowledge before publication. */
export async function writeCatalog<T>(
  store: Store,
  change: () => T,
): Promise<T> {
  if (store instanceof CatalogProjection) {
    const result = await store.commitCatalog(change);
    return result;
  }
  return change();
}
