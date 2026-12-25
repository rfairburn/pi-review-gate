import type { WindowsNativeFileReplacement } from "./windows-native-peer-replacement";

/**
 * Synchronous protection seam for explicitly opened peer state.
 *
 * The caller fences path and descriptor identity. Protection methods may be
 * called only for objects the caller has just created and still positively
 * owns; they are not a repair API for pre-existing account files. Secret bytes
 * must not be written until protection succeeds.
 */
export type WindowsPrivateArtifactIdentity = { readonly dev: bigint; readonly ino: bigint };
/** Creation succeeded, but the caller did not receive a verified object to use. */
export class WindowsArtifactCreatedButUnverifiedError extends Error {
	constructor(readonly artifactPath: string) {
		super("The created Windows artifact could not be verified or cleaned up.");
	}
}
export interface WindowsPrivateArtifactDirectoryReceipt extends WindowsPrivateArtifactIdentity {
	readonly path: string;
	createPrivateFile(name: string): number;
	removeFile(name: string, expected: WindowsPrivateArtifactIdentity): void;
	removeEmpty(): void;
}

/**
 * The same creation receipt with awaitable forms of every method, for callers
 * that must not block their event loop on a helper round trip (Refs #1055).
 * Each async method performs the identical checks, in the identical order, as
 * its sync counterpart and rejects with the identical fixed error; only the
 * helper round trip is awaited. The sync methods stay so one receipt can be
 * used either way.
 */
export interface WindowsPrivateArtifactDirectoryAsyncReceipt extends WindowsPrivateArtifactDirectoryReceipt {
	createPrivateFileAsync(name: string): Promise<number>;
	removeFileAsync(name: string, expected: WindowsPrivateArtifactIdentity): Promise<void>;
	removeEmptyAsync(): Promise<void>;
}

export interface PeerStatePermissionPolicy {
	/** Real owner-controlled parent directory; public read access is permissible. */
	assertOwnerControlledDirectory(path: string): void;
	/**
	 * Optional read-only proof for an EXISTING higher ancestor above an artifact
	 * parent (Windows native MCP staging and consumption only): a real directory
	 * that no untrusted principal can rewrite, and through which (no
	 * `FILE_DELETE_CHILD`, no file/entry replacement right) no untrusted
	 * principal can remove or replace an existing entry. It does not vouch for a
	 * child's own descriptor, which may grant `DELETE`: the caller proves each
	 * component of the checked chain from its own descriptor, top-down. It
	 * grants nothing and requires no authority for this account.
	 * Callers without it fall back to the stricter
	 * {@link assertOwnerControlledDirectory}; it never stands in for that proof on
	 * a directory anything is created in.
	 */
	assertReplacementProtectedAncestor?(path: string): void;
	/**
	 * Optional read-only proof (#682, Windows Claude callback lane only) that an
	 * EXISTING executable file cannot be modified, replaced, or re-permissioned by
	 * any untrusted principal. It vouches for that file's own descriptor only; the
	 * caller proves every ancestor with {@link assertReplacementProtectedAncestor}.
	 * A policy without it proves nothing for an executable.
	 */
	assertProtectedExecutable?(path: string): void;
	/** Real private directory, with verified owner-only access. */
	assertPrivateDirectory(path: string): void;
	/** Establish and verify privacy on a positively owned new directory. */
	protectCreatedDirectory(path: string): void;
	/** Windows native artifacts only: apply or inspect the DACL on the exact opened object, never an operator parent. */
	createPrivateArtifactDirectory?(prefix: string): WindowsPrivateArtifactDirectoryReceipt;
	protectCreatedArtifactDirectory?(path: string, expected: WindowsPrivateArtifactIdentity): void;
	protectCreatedArtifactFile?(path: string, expected: WindowsPrivateArtifactIdentity): void;
	assertPrivateArtifactDirectory?(path: string, expected: WindowsPrivateArtifactIdentity): void;
	assertPrivateArtifactFile?(path: string, expected: WindowsPrivateArtifactIdentity): void;
	consumePrivateArtifactFile?(path: string, root: WindowsPrivateArtifactIdentity, file: WindowsPrivateArtifactIdentity): boolean;
	/**
	 * Optional awaited variants (Refs #1055) of the native-artifact members
	 * above, for launch preparation that must keep the host event loop running
	 * while a helper child works. Each performs the identical checks, in the
	 * identical order, with the identical fixed refusals as its sync
	 * counterpart; the returned promise rejects with the same error the sync
	 * member throws. A policy without them offers no async proof.
	 */
	createPrivateArtifactDirectoryAsync?(prefix: string): Promise<WindowsPrivateArtifactDirectoryAsyncReceipt>;
	protectCreatedArtifactDirectoryAsync?(path: string, expected: WindowsPrivateArtifactIdentity): Promise<void>;
	protectCreatedArtifactFileAsync?(path: string, expected: WindowsPrivateArtifactIdentity): Promise<void>;
	assertPrivateArtifactDirectoryAsync?(path: string, expected: WindowsPrivateArtifactIdentity): Promise<void>;
	assertPrivateArtifactFileAsync?(path: string, expected: WindowsPrivateArtifactIdentity): Promise<void>;
	assertProtectedExecutableAsync?(path: string): Promise<void>;
	/** Real private regular file, never a symlink/reparse or unsafe-permission file. */
	assertPrivateFile(path: string): void;
	/** Establish and verify privacy on a positively owned empty new file. */
	protectCreatedFile(path: string): void;
	/**
	 * Test seam only: stands in for the native Windows replacement of an existing
	 * document. The production policy never defines it, so the stores always use
	 * {@link windowsNativeReplaceExistingFile} there. They run their own receipt
	 * and protection checks after either one.
	 */
	replaceExistingFile?(request: WindowsNativeFileReplacement): boolean;
}
