package io.github.rfairburn.pireviewgate.ui

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.hosts.ConfiguredHost
import io.github.rfairburn.pireviewgate.core.hosts.Endpoint
import io.github.rfairburn.pireviewgate.core.hosts.HostLabel
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneFailureReason
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneWorkspaceRequest
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Synthetic component rendering for the New Session form's explicit clone mode
 * (#857): the three-way destination choice for a clone-capable owner, the URL and
 * optional branch-or-tag fields, submit blocking for invalid or unsupported
 * choices, the fixed clone result notices, and the unchanged checkbox shape for an
 * owner without clone. Nothing here contacts an owner, runs Git, or proves a
 * controller behavior: it checks what the form draws and which intents a tap emits.
 */
@RunWith(AndroidJUnit4::class)
class CloneWorkspaceDialogComponentTest {
    @get:Rule val compose = createAndroidComposeRule<UiVerificationActivity>()

    private val hostId = NativeUiFixtures.hostA
    private val run = NativeUiFixtures.RUN_A
    private val url = "https://git.example.test/team/repo.git"

    private fun host(capabilities: List<String>): HostUiState = HostUiState(
        host = ConfiguredHost(hostId, HostLabel.parse("Owner A"), Endpoint("fixture-a.invalid", 8443)),
        connection = HostConnectionState.CONNECTED,
        roster = RosterSnapshot(RosterFreshness.CURRENT, run, 7, emptyList()),
        capabilities = HostCapabilities.fromAcknowledged(capabilities, 1),
    )

    private val cloneOwner = host(listOf(
        RosterWire.CREATE_CAPABILITY, RosterWire.CREATE_WORKSPACE_CAPABILITY, RosterWire.CLONE_WORKSPACE_CAPABILITY,
    ))
    private val mkdirOwner = host(listOf(RosterWire.CREATE_CAPABILITY, RosterWire.CREATE_WORKSPACE_CAPABILITY))

    private fun proof() =
        MutableUiActionProof(UiActionTargetToken(UiProofScreen.SESSION_CREATE, hostId, hostRunId = run, generation = 1))

    private fun state(
        host: HostUiState,
        formProof: UiActionProof,
        clone: Boolean = false,
        urlDraft: String = "",
        branchDraft: String = "",
        notice: CloneCreateNotice? = null,
        workspace: String = "/synthetic/new-clone",
        routeResult: CloneCreateNotice? = null,
    ) = ClientUiState(
        hostStates = listOf(host),
        dialogs = ClientDialogs(createSession = CreateSessionDialog(
            owners = listOf(OwnerChoice.of(host)), selectedHostId = hostId,
            provider = CreateProviderChoice.Pi, workspaceDraft = workspace, proof = formProof,
            cloneWorkspace = clone, cloneUrlDraft = urlDraft, cloneBranchDraft = branchDraft, cloneNotice = notice,
        ), cloneRouteResult = routeResult),
    )

    private fun show(fixture: NativeUiFixture, formProof: UiActionProof) {
        compose.setContent { fixture.Content() }
        compose.waitForIdle()
        compose.waitUntil(10_000) { formProof.grantsAction() }
    }

    private fun dialogControl(text: String, substring: Boolean = false) =
        compose.onNode(hasText(text, substring = substring) and hasAnyAncestor(isDialog()))

    // Notices follow the editable fields in the scrolling body. Return to the
    // owner line so a subsequent edit or submission has a visible target again.
    private fun checkScrollableNotice(text: String) {
        dialogControl(text, substring = true).performScrollTo().assertIsDisplayed()
        dialogControl("Owner A", substring = true).performScrollTo().assertIsDisplayed()
        compose.waitForIdle()
    }

    @Test fun cloneOwnerDrawsAnExplicitThreeWayChoiceStartingAtUseExisting() {
        val formProof = proof()
        val fixture = NativeUiFixture(state(cloneOwner, formProof))
        show(fixture, formProof)
        dialogControl("Use existing workspace").assertIsDisplayed().assertIsSelected()
        dialogControl("Create missing workspace directory").assertIsDisplayed().assertIsNotSelected()
        dialogControl("Clone Git repository").assertIsDisplayed().assertIsNotSelected()
        compose.onAllNodesWithText("Repository URL", substring = true).assertCountEquals(0)
        dialogControl("Clone Git repository").performClick()
        compose.runOnIdle {
            assertEquals(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.CLONE),
                fixture.intents.last { it.intent is ClientIntent.SetCreateWorkspaceMode }.intent)
            assertTrue(fixture.intents.none { it.intent is ClientIntent.SubmitSessionCreate })
        }
    }

    @Test fun cloneModeBlocksSubmitUntilTheUrlIsValidThenSubmitsTheVerbatimRequest() {
        val empty = proof()
        val fixture = NativeUiFixture(state(cloneOwner, empty, clone = true))
        show(fixture, empty)
        dialogControl("Clone Git repository").assertIsSelected()
        dialogControl("Repository URL", substring = true).assertIsDisplayed()
        dialogControl("Branch or tag", substring = true).assertIsDisplayed()
        dialogControl("Create session").assertIsNotEnabled()

        val withSecret = proof()
        compose.runOnIdle { fixture.state = state(cloneOwner, withSecret, clone = true, urlDraft = "https://u:p@git.example.test/r.git") }
        compose.waitUntil(10_000) { withSecret.grantsAction() }
        checkScrollableNotice("without credentials")
        dialogControl("Create session").assertIsNotEnabled()

        val badBranch = proof()
        compose.runOnIdle { fixture.state = state(cloneOwner, badBranch, clone = true, urlDraft = url, branchDraft = "bad..ref") }
        compose.waitUntil(10_000) { badBranch.grantsAction() }
        checkScrollableNotice("valid branch or tag")
        dialogControl("Create session").assertIsNotEnabled()

        val valid = proof()
        compose.runOnIdle { fixture.state = state(cloneOwner, valid, clone = true, urlDraft = url, branchDraft = "v1.2.0") }
        compose.waitUntil(10_000) { valid.grantsAction() }
        dialogControl("Create session").assertIsEnabled().performClick()
        compose.runOnIdle {
            val submit = fixture.intents.last { it.intent is ClientIntent.SubmitSessionCreate }.intent
                as ClientIntent.SubmitSessionCreate
            assertEquals(CloneWorkspaceRequest(url, "v1.2.0"), submit.clone)
            assertFalse(submit.createWorkspace)
            assertSame(valid, submit.proof)
        }
    }

    @Test fun typingEmitsTheVerbatimCloneDrafts() {
        val formProof = proof()
        val fixture = NativeUiFixture(state(cloneOwner, formProof, clone = true))
        show(fixture, formProof)
        dialogControl("Repository URL", substring = true).performTextInput(" $url")
        compose.runOnIdle {
            assertEquals(ClientDraft.CloneUrl(" $url"),
                (fixture.intents.last { (it.intent as? ClientIntent.UpdateDraft)?.draft is ClientDraft.CloneUrl }
                    .intent as ClientIntent.UpdateDraft).draft)
        }
    }

    @Test fun heldCloneChoiceOnAnOlderOwnerStaysVisibleAndBlocksSubmit() {
        val formProof = proof()
        val fixture = NativeUiFixture(state(mkdirOwner, formProof, clone = true, urlDraft = url))
        show(fixture, formProof)
        dialogControl("Clone Git repository").assertIsDisplayed().assertIsSelected()
        checkScrollableNotice("does not support cloning")
        dialogControl("Create session").assertIsNotEnabled()
        dialogControl("Use existing workspace").performClick()
        compose.runOnIdle {
            assertEquals(ClientIntent.SetCreateWorkspaceMode(CreateWorkspaceMode.EXISTING),
                fixture.intents.last { it.intent is ClientIntent.SetCreateWorkspaceMode }.intent)
            assertTrue(fixture.intents.none { it.intent is ClientIntent.SubmitSessionCreate })
        }
    }

    @Test fun ownerWithoutCloneKeepsTheExistingCheckboxShape() {
        val formProof = proof()
        val fixture = NativeUiFixture(state(mkdirOwner, formProof))
        show(fixture, formProof)
        dialogControl("Create missing workspace directory").assertIsDisplayed().assertIsOff()
        compose.onAllNodesWithText("Clone Git repository").assertCountEquals(0)
        compose.onAllNodesWithText("Use existing workspace").assertCountEquals(0)
    }

    @Test fun cloneResultNoticesAreFixedAndAdviseInspection() {
        val first = proof()
        val fixture = NativeUiFixture(state(cloneOwner, first, clone = true, urlDraft = url))
        show(fixture, first)
        compose.onAllNodesWithText(".pi-clone-", substring = true).assertCountEquals(0)
        for ((notice, text) in listOf(
            CloneCreateNotice.Failed(CloneFailureReason.DESTINATION) to "new or empty, accessible destination",
            CloneCreateNotice.Failed(CloneFailureReason.GIT) to "Git clone failed",
            CloneCreateNotice.Failed(CloneFailureReason.TIMEOUT) to "Git clone timed out",
            CloneCreateNotice.Failed(CloneFailureReason.CHECKOUT) to "usable checkout",
            CloneCreateNotice.Failed(CloneFailureReason.CANCELLED) to "Git clone was cancelled",
            CloneCreateNotice.NotStarted to "No session was confirmed started",
        )) {
            val formProof = proof()
            compose.runOnIdle { fixture.state = state(cloneOwner, formProof, clone = true, urlDraft = url, notice = notice) }
            compose.waitUntil(10_000) { formProof.grantsAction() }
            checkScrollableNotice(text)
            // Every notice advises checking the destination and its parent for a
            // leftover private staging folder before retrying.
            dialogControl(text, substring = true)
                .assertTextContains(".pi-clone-", substring = true)
                .assertTextContains("parent", substring = true)
            // The fixed text never repeats the URL; only the editable URL field holds it.
            compose.onAllNodes(hasText(url, substring = true) and hasAnyAncestor(isDialog()) and !hasSetTextAction())
                .assertCountEquals(0)
        }
        compose.runOnIdle { assertTrue(fixture.intents.none { it.intent is ClientIntent.SubmitSessionCreate }) }
    }

    @Test fun aBodyTallerThanTheScreenScrollsWhileCreateAndDismissStayVisible() {
        // A wrapping workspace path near its 2048-code-point bound, the clone fields,
        // their invalid-value notices, and a result notice together outgrow any phone
        // screen (and the space left by an open keyboard). The action row must keep
        // its height and stay on screen while the body scrolls in the gate viewport.
        val tallWorkspace = "/synthetic/" + "segment/".repeat(250)
        val formProof = proof()
        val fixture = NativeUiFixture(state(
            cloneOwner, formProof, clone = true, urlDraft = "/not/a/url", branchDraft = "bad..ref",
            notice = CloneCreateNotice.NotStarted, workspace = tallWorkspace,
        ))
        show(fixture, formProof)
        dialogControl("Create session").assertIsDisplayed()
        dialogControl("Dismiss", substring = true).assertIsDisplayed()

        // Every field below the tall path is reachable by scrolling the body ...
        dialogControl("Branch or tag", substring = true).performScrollTo().assertIsDisplayed()
        dialogControl("valid branch or tag", substring = true).performScrollTo().assertIsDisplayed()
        dialogControl("No session was confirmed started", substring = true).performScrollTo().assertIsDisplayed()
        // ... and the action row is still on screen afterwards.
        dialogControl("Create session").assertIsDisplayed().assertIsNotEnabled()
        dialogControl("Dismiss", substring = true).assertIsDisplayed()

        // With valid clone values the same tall form submits from the visible button.
        // The owner identity line must be readable for the receipt to grant, so the
        // body is scrolled back to it first; the action row never needed scrolling.
        dialogControl("Owner A", substring = true).performScrollTo()
        val valid = proof()
        compose.runOnIdle {
            fixture.state = state(cloneOwner, valid, clone = true, urlDraft = url, workspace = tallWorkspace)
        }
        compose.waitUntil(10_000) { valid.grantsAction() }
        dialogControl("Create session").assertIsDisplayed().assertIsEnabled().performClick()
        compose.runOnIdle {
            val submit = fixture.intents.last { it.intent is ClientIntent.SubmitSessionCreate }.intent
                as ClientIntent.SubmitSessionCreate
            assertEquals(tallWorkspace, submit.workspace)
            assertEquals(CloneWorkspaceRequest(url, null), submit.clone)
        }
    }

    @Test fun aSettledCloneFailureIsVisibleWithoutScrollingOnAShortScreen() {
        // A body taller than any phone screen, at the top where the owner identity line
        // the receipt needs is readable — exactly where the operator submits from.
        val tallWorkspace = "/synthetic/" + "segment/".repeat(250)
        val formProof = proof()
        val fixture = NativeUiFixture(state(cloneOwner, formProof, clone = true, urlDraft = url, workspace = tallWorkspace))
        show(fixture, formProof)
        dialogControl("Owner A", substring = true).assertIsDisplayed()

        // The clone fails: the form keeps its copy below the viewport, and the same fixed
        // result is shown as the dismiss-only result outside the scrolling body.
        val failed = CloneCreateNotice.Failed(CloneFailureReason.GIT)
        compose.runOnIdle {
            fixture.state = state(cloneOwner, formProof, clone = true, urlDraft = url, workspace = tallWorkspace,
                notice = failed, routeResult = failed)
        }
        compose.waitForIdle()
        val resultDialog = isDialog() and hasAnyDescendant(hasText("Clone result"))
        compose.onNode(hasText("Clone result") and hasAnyAncestor(isDialog())).assertIsDisplayed()
        compose.onNode(hasText("Git clone failed.", substring = true) and hasAnyAncestor(resultDialog))
            .assertIsDisplayed()
        compose.onNode(hasText(".pi-clone-", substring = true) and hasAnyAncestor(resultDialog)).assertIsDisplayed()
        compose.onAllNodes(hasText("example.test", substring = true) and hasAnyAncestor(resultDialog))
            .assertCountEquals(0)

        // Dismiss-only: it emits only its own dismissal, never a submit or a retry.
        compose.onNode(hasText("Dismiss") and hasAnyAncestor(resultDialog)).performClick()
        compose.runOnIdle {
            assertTrue(fixture.intents.any {
                it.intent == ClientIntent.DismissDialog(ClientDialogKind.CLONE_ROUTE_RESULT)
            })
            assertTrue(fixture.intents.none { it.intent is ClientIntent.SubmitSessionCreate })
        }
    }
}
