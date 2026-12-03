/** Type-only contract between the owning manager and the local Edit form. */
declare const nativeCodexNameEditBrand: unique symbol;

/** In-process, single-use owner edit admission. Its value carries no provider or row data. */
export type NativeCodexNameEdit = { readonly [nativeCodexNameEditBrand]: true };

/** `unconfirmed` does not imply the write was rolled back or safe to replay. */
export type NativeCodexNameEditResult = "renamed" | "refused" | "unconfirmed";
