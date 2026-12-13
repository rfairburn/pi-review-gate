package io.github.rfairburn.pireviewgate.core.protocol.roster

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The clone URL and branch-or-tag rules (#857): HTTPS and SSH (including the
 * `user@host:path` form) only, no inline secrets, local paths, helpers, or option
 * confusion; Git's reference-name rule for the branch; single-line, control- and
 * whitespace-free, byte-bounded, and never trimmed. Synthetic values only.
 */
class CloneWorkspaceTextTest {

    @Test
    fun `HTTPS and SSH sources the owner admits are accepted verbatim`() {
        for (url in listOf(
            "https://git.example.test/team/repo.git",
            "https://git.example.test/team/repo",
            "https://git.example.test/x",
            "https://git.example.test:8443/team/repo.git",
            "https://[2001:db8::1]:8443/repo.git",
            "https://git.example.test/team/sub%20dir/repo.git",
            "https://git.example.test/team/repo@v2:x",
            "https://_internal-git/repo.git",
            "ssh://git.example.test/team/repo.git",
            "ssh://git@git.example.test/team/repo.git",
            "ssh://git@git.example.test:2222/team/repo.git",
            "ssh://_svc@[2001:db8::1]:22/repo.git",
            "git@git.example.test:team/repo.git",
            "git@git.example.test:/srv/git/repo.git",
            "git@git.example.test:-repo",
            "deploy.user@git.example.test:repo.git",
            "git@[2001:db8::1]:team/repo.git",
            "git@host-:repo",
        )) {
            assertTrue(CloneWorkspaceText.isUrl(url), url)
        }
    }

    @Test
    fun `everything outside the owner rule is refused`() {
        for (url in listOf(
            "",
            // A mandatory non-empty path for both schemes.
            "https://git.example.test",
            "https://git.example.test/",
            "ssh://git.example.test",
            "ssh://git.example.test/",
            // Case-sensitive schemes.
            "HTTPS://git.example.test/repo.git",
            "Https://git.example.test/repo.git",
            "SSH://git@git.example.test/repo.git",
            // No user on HTTPS, no password on SSH.
            "https://user:token@git.example.test/repo.git",
            "https://token@git.example.test/repo.git",
            "ssh://git:password@git.example.test/repo.git",
            "ssh://a@b@git.example.test/repo.git",
            // Hosts and users are the owner's ASCII names or bracketed hex literals.
            "https://ex\u00e4mple.test/repo.git",
            "git@ex\u00e4mple.test:repo.git",
            "j\u00f6rg@git.example.test:repo.git",
            "us~er@git.example.test:repo.git",
            "ssh://us~er@git.example.test/repo.git",
            "https://.git.example.test/repo",
            "https://-git.example.test/repo",
            "https://[::ffff:192.0.2.1]/repo",
            "https://:443/repo",
            "https://git.example.test:0/repo",
            "https://git.example.test:65536/repo",
            "https://git.example.test:123456/repo",
            "https://git.example.test:abc/repo",
            // Encoded NUL and line breaks, any case.
            "https://git.example.test/repo%00.git",
            "https://git.example.test/repo%0a.git",
            "https://git.example.test/repo%0A.git",
            "https://git.example.test/repo%0d.git",
            "git@git.example.test:repo%0D",
            // Queries, fragments, backslashes.
            "https://git.example.test/repo.git?token=abc",
            "https://git.example.test/repo.git#main",
            "https://git.example.test/repo\\x.git",
            // Other schemes, local paths, helpers, option confusion.
            "http://git.example.test/repo.git",
            "git://git.example.test/repo.git",
            "file:///srv/git/repo.git",
            "/srv/git/repo.git",
            "./repo",
            "../repo",
            "C:\\repos\\repo",
            "C:repo",
            "repo",
            "git.example.test:team/repo.git",
            "ext::sh -c touch% /tmp/pwned",
            "fd::17",
            "--upload-pack=touch /tmp/x",
            "-oProxyCommand=x@host:repo",
            "ssh://-oProxyCommand=x/repo",
            "git@-oProxyCommand=x:repo",
            "git@host:",
            "git@host::repo",
            ".git@host:repo",
            // Whitespace, controls, lone surrogates, and the two invisible joiners.
            " https://git.example.test/repo.git",
            "https://git.example.test/repo.git ",
            "https://git.example.test/my repo.git",
            "https://git.example.test/repo.git\n",
            "https://git.example.test/re\u0000po.git",
            "https://git.example.test/re\u0085po.git",
            "https://git.example.test/re\u2028po.git",
            "https://git.example.test/re\u00A0po.git",
            "https://git.example.test/re\uFEFFpo.git",
            "https://git.example.test/re\u200Bpo.git",
            "https://git.example.test/re\u2060po.git",
            "https://git.example.test/\uD800",
            "https://git.example.test/" + "a".repeat(CloneWorkspaceText.MAX_URL_BYTES),
        )) {
            assertFalse(CloneWorkspaceText.isUrl(url), url)
        }
    }

    @Test
    fun `the URL bound counts UTF-8 bytes`() {
        val prefix = "https://git.example.test/"
        val fits = prefix + "a".repeat(CloneWorkspaceText.MAX_URL_BYTES - prefix.length)
        assertTrue(CloneWorkspaceText.isUrl(fits))
        assertFalse(CloneWorkspaceText.isUrl(fits + "a"))
        // A two-byte character counts twice.
        val multi = prefix + "é".repeat((CloneWorkspaceText.MAX_URL_BYTES - prefix.length) / 2 + 1)
        assertFalse(CloneWorkspaceText.isUrl(multi))
    }

    @Test
    fun `branch and tag names follow Git's reference rule`() {
        for (branch in listOf("main", "release/1.2", "v1.2.0", "feature-x_y", "user/topic/part", "é-branch", "a@b", "@x")) {
            assertTrue(CloneWorkspaceText.isBranch(branch), branch)
        }
        for (branch in listOf(
            "", " main", "main ", "my branch", "-b", "--orphan", "a..b", "a~1", "a^", "a:b", "a?", "a*", "a[b",
            "a\\b", "@", "a@{1}", "/main", "main/", "a//b", ".hidden", "a/.hidden", "main.", "topic.lock",
            "a/b.lock/c", "main\n", "ma\u0000in", "ma\tin", "\uDC00", "ma\u200Bin", "ma\u2060in", "ma\u00A0in",
            "b".repeat(CloneWorkspaceText.MAX_BRANCH_BYTES + 1),
        )) {
            assertFalse(CloneWorkspaceText.isBranch(branch), branch)
        }
        assertTrue(CloneWorkspaceText.isBranch("b".repeat(CloneWorkspaceText.MAX_BRANCH_BYTES)))
    }

    @Test
    fun `a request is valid only when both values pass and an absent branch means the Git default`() {
        assertTrue(CloneWorkspaceRequest("git@git.example.test:repo.git").isValid)
        assertTrue(CloneWorkspaceRequest("git@git.example.test:repo.git", "main").isValid)
        assertFalse(CloneWorkspaceRequest("git@git.example.test:repo.git", "").isValid)
        assertFalse(CloneWorkspaceRequest("/srv/repo", "main").isValid)
    }
}
