import { loadReleaseModule } from "./release-scripts";

export const ANDROID_SIGNING_CERT_SHA256 = "a".repeat(64);

interface ReleaseCommonModule {
  sha256Buffer(buffer: Buffer | string): string;
}

interface ReleaseAndroidModule {
  SCHEMA: string;
  TOOLCHAIN: Record<string, unknown>;
  identity(eligibility: { n: number; tag: string; target: string }): Record<string, unknown>;
}

const common = loadReleaseModule<ReleaseCommonModule>("common.cjs");
const android = loadReleaseModule<ReleaseAndroidModule>("android.cjs");

export function releaseAndroidAssets(eligibility: { n: number; tag: string; target: string }) {
  const { n, target } = eligibility;
  const apk = Buffer.from(`signed APK fixture for ${target}`);
  const sha256 = common.sha256Buffer(apk);
  const provenance = {
    schema: android.SCHEMA,
    source: android.identity(eligibility),
    unsigned: { sha256: "b".repeat(64), size: 12 },
    signed: { sha256, size: apk.length },
    certificateSha256: ANDROID_SIGNING_CERT_SHA256,
    toolchain: android.TOOLCHAIN,
  };
  return [
    { filename: `pi-review-gate-b${n}.apk`, buffer: apk },
    { filename: "ANDROID_SHA256SUMS", buffer: Buffer.from(`${sha256}  pi-review-gate-b${n}.apk\n`) },
    { filename: "android-provenance.json", buffer: Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`) },
  ].map((asset) => ({ ...asset, sha256: common.sha256Buffer(asset.buffer), size: asset.buffer.length }));
}

export function androidToolResult(n: number, file: string, args: string[]) {
  if (file.endsWith("aapt2")) return { status: 0, stdout: `package: name='io.github.rfairburn.pireviewgate' versionCode='${n}' versionName='0.1.0+${n}'\nminSdkVersion:'33'\ntargetSdkVersion:'37'\n` };
  // Pinned build-tools 37.0.0 labels the one signer per verification run: `V3.0 Signer:`
  // for the default run, `V2 Signer:` for the independent forced SDK 24–27 run.
  if (args[0] === "verify") {
    const forcedV2 = args.includes("--min-sdk-version");
    return { status: 0, stdout: `Verified using v2 scheme (APK Signature Scheme v2): ${forcedV2}\nVerified using v3 scheme (APK Signature Scheme v3): ${!forcedV2}\nNumber of signers: 1\n${forcedV2 ? "V2 Signer:" : "V3.0 Signer:"} certificate SHA-256 digest: ${ANDROID_SIGNING_CERT_SHA256}\n` };
  }
  return { status: 0, stdout: "" };
}
