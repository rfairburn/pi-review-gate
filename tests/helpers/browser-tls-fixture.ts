// Issue #833: shared fixture primitive for the three live-browser cases that
// serve their local origins over genuine end-to-end TLS. POSIX keeps the exact
// original self-signed `openssl req -x509` command writing the key and
// certificate into the case's own temporary root. On win32 the runner image
// has no `openssl`, so that spawn fails `spawnSync openssl ENOENT` before any
// browser starts; there the same fresh, real one-day self-signed RSA 2048
// SHA-256 certificate and matching PKCS#8 key are minted in memory with the
// platform Web Crypto and the dynamically loaded reflect-metadata plus
// @peculiar/x509 pair already used by src/session-host/network/identity.ts.
// On win32 the private key never touches disk, nothing is added to any trust
// store, and no production TLS validation or certificate-error seam changes:
// each case keeps every original assertion, real browser, deadline, and
// teardown with no skip, mock, or PATH change.
import { execFileSync } from "node:child_process";
import { createPrivateKey, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";

/** Fresh PEM key and certificate bytes ready for a node:https/node:tls server. */
export interface BrowserTlsMaterial {
  /** PKCS#8 PEM private key for the fixture origin. */
  key: Buffer;
  /** Self-signed PEM certificate matching the key. */
  cert: Buffer;
}

export interface BrowserTlsFixtureOptions {
  /** Certificate subject common name, e.g. "live.test" or "wss.test". */
  commonName: string;
  /** Optional DNS subjectAltName value, e.g. "wss.test". */
  subjectAltNameDns?: string;
  /** Where the POSIX openssl command writes; the case's own temp root. */
  keyPath: string;
  /** Where the POSIX openssl command writes; the case's own temp root. */
  certPath: string;
}

/**
 * Fresh genuine self-signed TLS material for one live-browser fixture origin:
 * the original openssl command on POSIX, an equivalent in-memory Web Crypto
 * mint on win32 where no external certificate tool exists.
 */
export async function createBrowserTlsFixture(options: BrowserTlsFixtureOptions): Promise<BrowserTlsMaterial> {
  if (process.platform !== "win32") {
    // The original POSIX path: same command, same destination files.
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes",
      "-keyout", options.keyPath, "-out", options.certPath,
      "-days", "1", "-subj", `/CN=${options.commonName}`,
      ...(options.subjectAltNameDns === undefined ? [] : ["-addext", `subjectAltName=DNS:${options.subjectAltNameDns}`]),
    ], { stdio: "ignore" });
    return { key: await readFile(options.keyPath), cert: await readFile(options.certPath) };
  }
  // Genuine in-process certificate: same RSA 2048 key, SHA-256 signature, and
  // one-day validity as the POSIX command. The decorator polyfill loads before
  // the certificate library, and neither loads at module import time, so POSIX
  // runs never touch these modules.
  const webcrypto = globalThis.crypto;
  if (!webcrypto?.subtle) throw new Error("Web Crypto is required to mint the Windows browser TLS fixture");
  await import("reflect-metadata");
  const x509 = await import("@peculiar/x509");
  const keys = (await webcrypto.subtle.generateKey({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
    hash: "SHA-256",
  }, true, ["sign", "verify"])) as CryptoKeyPair;
  const now = Date.now();
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomBytes(16).toString("hex"),
    name: `CN=${options.commonName}`,
    notBefore: new Date(now - 60_000),
    notAfter: new Date(now + 86_400_000),
    signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(false, undefined, true),
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment, true),
      ...(options.subjectAltNameDns === undefined
        ? []
        : [new x509.SubjectAlternativeNameExtension([{ type: "dns", value: options.subjectAltNameDns }])]),
    ],
  }, webcrypto as unknown as Parameters<typeof x509.X509CertificateGenerator.createSelfSigned>[1]);
  const privateKey = createPrivateKey({
    key: Buffer.from(await webcrypto.subtle.exportKey("pkcs8", keys.privateKey)),
    format: "der",
    type: "pkcs8",
  });
  return {
    key: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })),
    cert: Buffer.from(certificate.toString("pem")),
  };
}
