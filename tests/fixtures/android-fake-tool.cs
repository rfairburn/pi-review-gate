// Native Windows mirror of the FAKE_TOOL_SCRIPT shell fixture in
// tests/release-android.cases.cjs, for the two Android release CLI fake-tool
// cases. Windows cannot spawn an extensionless POSIX shell file, so the
// fixture compiles this one portable console program with the inbox .NET
// Framework csc.exe and copies it under the pinned build-tools names
// (aapt2.exe, zipalign.exe, apksigner.exe): the production CLI's unchanged
// extensionless binary requests then reach a real console executable through
// the default .exe lookup a native Windows process spawn performs.
//
// The program decides which pinned binary it stands for from its own
// executable name and then reproduces FAKE_TOOL_SCRIPT exactly: the
// deliberate mock stdout/stderr that echo the hostile planted environment
// values, the mock-only failure switches and their exit codes (3, 4, 5), the
// unsigned-input refusal (exit 1), the -c alignment check, the v2/v3
// verification records for the pinned certificate, and the aligned/signed APK
// file copies. Output uses explicit "\n" line endings so the emitted bytes
// match the POSIX shell fixture on both platforms. Nothing here is a real
// Android SDK tool, and it never reads a real key.
using System;
using System.IO;

internal static class AndroidFakeTool
{
    private static string Env(string name)
    {
        string value = Environment.GetEnvironmentVariable(name);
        return value == null ? "" : value;
    }

    private static int Main(string[] args)
    {
        string tool = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]);
        Console.Out.Write("MOCK-" + tool + "-STDOUT " + Env("ANDROID_SIGNING_PASSWORD") + " "
            + Env("ANDROID_SIGNING_ALIAS") + " " + Env("ANDROID_SIGNING_KEYSTORE_BASE64") + "\n");
        Console.Out.Flush();
        Console.Error.Write("MOCK-" + tool + "-STDERR " + Env("ANDROID_SIGNING_PASSWORD") + "\n");
        Console.Error.Flush();
        try
        {
            return Run(tool, args);
        }
        catch (Exception)
        {
            // A failed cp exits 1 with its complaint on stderr only. A broken
            // fixture fails the same closed way instead of throwing a stack
            // trace into the captured pipe.
            return 1;
        }
    }

    private static int Run(string tool, string[] args)
    {
        string last = "";
        string previous = "";
        for (int index = 0; index < args.Length; index += 1)
        {
            previous = last;
            last = args[index];
        }
        if (tool == "aapt2")
        {
            if (Env("FAKE_AAPT2_FAIL") == "1") return 3;
            Console.Out.Write("package: name='io.github.rfairburn.pireviewgate' versionCode='257' versionName='0.1.0+257'\n"
                + "minSdkVersion:'33'\ntargetSdkVersion:'37'\n");
            Console.Out.Flush();
            return 0;
        }
        if (tool == "zipalign")
        {
            if (Env("FAKE_ZIPALIGN_FAIL") == "1") return 4;
            if (args.Length > 0 && args[0] == "-c") return 0;
            File.Copy(previous, last, true);
            return 0;
        }
        if (args.Length > 0 && args[0] == "sign")
        {
            if (Env("FAKE_APKSIGNER_SIGN_FAIL") == "1") return 5;
            string outPath = null;
            string seen = "";
            for (int index = 0; index < args.Length; index += 1)
            {
                if (seen == "--out") outPath = args[index];
                seen = args[index];
            }
            if (outPath == null) return 1;
            File.Copy(last, outPath, true);
            return 0;
        }
        if (last.EndsWith("unsigned.apk", StringComparison.Ordinal)) return 1;
        bool forced = false;
        for (int index = 0; index < args.Length; index += 1)
        {
            if (args[index] == "--min-sdk-version") forced = true;
        }
        if (forced)
        {
            Console.Out.Write("Verified using v2 scheme (APK Signature Scheme v2): true\n"
                + "Verified using v3 scheme (APK Signature Scheme v3): false\n"
                + "Number of signers: 1\n"
                + "V2 Signer: certificate SHA-256 digest: " + Env("FAKE_CERT") + "\n");
        }
        else
        {
            Console.Out.Write("Verified using v2 scheme (APK Signature Scheme v2): false\n"
                + "Verified using v3 scheme (APK Signature Scheme v3): true\n"
                + "Number of signers: 1\n"
                + "V3.0 Signer: certificate SHA-256 digest: " + Env("FAKE_CERT") + "\n");
        }
        Console.Out.Flush();
        return 0;
    }
}
