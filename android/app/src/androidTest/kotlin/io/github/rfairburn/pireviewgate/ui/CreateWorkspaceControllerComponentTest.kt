package io.github.rfairburn.pireviewgate.ui

import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.ui.WorkspaceObservedState as ObservedState
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The production controller's request-specific "Create missing workspace directory"
 * choice (#493): fresh forms start unchecked, every toggle retires and rebinds the
 * form receipt, a checked choice survives an owner change and blocks submit on an
 * owner that cannot honour it, and a reopened form starts unchecked again.
 * Synthetic registry/runtime observations only: no host, transport, or owner
 * operation is installed, and nothing here creates a directory.
 */
@RunWith(AndroidJUnit4::class)
class CreateWorkspaceControllerComponentTest : WorkspaceControllerHarness() {
    override fun registryObservation() = ObservedState.registry()
    override fun runtimeObservation() = ObservedState.runtime()

    @Test fun freshFormIsUncheckedAndEveryToggleRetiresTheReceipt() {
        val start = start()
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        assertFalse("a fresh form is unchecked", start.form().createWorkspace)
        assertFalse(start.form().showsCreateWorkspace)

        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        assertFalse(start.form().createWorkspace)
        assertTrue("a supporting owner draws the choice", start.form().showsCreateWorkspace)
        val unchecked = start.form().proof

        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(true)) }
        val checked = start.form().proof
        assertTrue(start.form().createWorkspace)
        assertNotSame(unchecked, checked)
        assertFalse("the previous receipt is retired", unchecked.isCurrent)

        // Re-asserting the same value is not an edit and keeps the exact receipt.
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(true)) }
        assertSame(checked, start.form().proof)

        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(false)) }
        assertFalse(start.form().createWorkspace)
        assertNotSame(checked, start.form().proof)
        assertFalse(checked.isCurrent)

        // Owner, provider, and workspace edits keep the operator's choice.
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(true)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.Workspace("/synthetic/new"))) }
        assertTrue(start.form().createWorkspace)
        val native = start.form().providerOptions.filterIsInstance<CreateProviderChoice.Native>().single()
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(native)) }
        assertTrue(start.form().createWorkspace)
        assertEquals(native, start.form().provider)

        // Nothing is persisted: a reopened form starts unchecked again.
        compose.runOnIdle { start.intent(ClientIntent.DismissDialog(ClientDialogKind.CREATE_SESSION)) }
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        assertFalse(start.form().createWorkspace)
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        assertFalse(start.form().createWorkspace)
    }

    @Test fun checkedChoiceSurvivesAnUnsupportingOwnerAndIsRefusedNotDropped() {
        val start = start()
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.Workspace("/synthetic/new"))) }
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(true)) }

        // A legacy Pi owner without the flag: the choice stays checked and visible.
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostC)) }
        val held = start.form()
        assertTrue(held.createWorkspace)
        assertTrue(held.showsCreateWorkspace)
        assertTrue(held.createWorkspaceBlocked)
        assertEquals(CreateProviderChoice.Pi, held.provider)

        // Submitting the checked form there is refused before anything is admitted.
        commit(held.proof)
        compose.runOnIdle {
            start.intent(ClientIntent.SubmitSessionCreate(ObservedState.hostC, held.workspaceDraft, held.proof,
                CreateProviderChoice.Pi, createWorkspace = true))
        }
        assertNull("nothing was submitted", submitted(start))
        assertEquals(
            "Create not submitted: this host does not support creating a missing workspace directory",
            start.status.value,
        )
        assertTrue("the choice is never cleared on the operator's behalf", start.form().createWorkspace)

        // The operator clears it; the same owner then submits the legacy unchecked create.
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(false)) }
        assertFalse(start.form().createWorkspaceBlocked)
        assertFalse("an unsupporting owner hides the cleared choice", start.form().showsCreateWorkspace)
    }

    @Test fun submitRefusesAStaleReceiptOrAMismatchedFlag() {
        val start = start()
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        compose.runOnIdle { start.intent(ClientIntent.UpdateDraft(ClientDraft.Workspace("/synthetic/new"))) }
        val uncheckedForm = start.form()
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(true)) }
        val checkedForm = start.form()
        commit(checkedForm.proof)

        // A submit drawn from the earlier unchecked receipt is stale and does nothing.
        compose.runOnIdle {
            start.intent(ClientIntent.SubmitSessionCreate(ObservedState.hostA, uncheckedForm.workspaceDraft,
                uncheckedForm.proof, CreateProviderChoice.Pi, createWorkspace = false))
        }
        assertNull(submitted(start))
        // A submit whose flag disagrees with the form's own choice does nothing.
        compose.runOnIdle {
            start.intent(ClientIntent.SubmitSessionCreate(ObservedState.hostA, checkedForm.workspaceDraft,
                checkedForm.proof, CreateProviderChoice.Pi, createWorkspace = false))
        }
        assertNull(submitted(start))

        // The exact checked form is captured with its choice bound into the activation.
        // Read synchronously at the submit boundary: no lane is installed, so the
        // launched admission later refuses and retires this activation.
        // The form itself still holds the exact checked choice under the committed receipt.
        // (Admitting a real submit needs an attached lane, which this harness never
        // installs; the bound activation/proof/command identity is covered by the
        // client-core AcceptedCreateActivation and endpoint tests.)
        assertSame(checkedForm.proof, start.form().proof)
        assertTrue(start.form().createWorkspace)
    }

    @Test fun busyFormKeepsItsFrozenChoice() {
        val start = start()
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        val form = start.form()
        val busy = busyForms(start)
        compose.runOnIdle { busy.add(form.proof) }
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(true)) }
        assertFalse("an admitting form is never edited", start.form().createWorkspace)
        assertSame(form.proof, start.form().proof)
        compose.runOnIdle { busy.remove(form.proof) }
    }

    @Test fun nativeOnlyOwnerCarriesTheChoiceAndPiDefaultsAreUnchanged() {
        val start = start()
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostE)) }
        val form = start.form()
        assertTrue(form.showsCreateWorkspace)
        assertFalse(form.createWorkspace)
        // The existing native-only rule is unchanged: no Pi is drawn as chosen.
        assertNull(form.shownProvider)
        assertFalse(form.providerOptions.contains(CreateProviderChoice.Pi))
        compose.runOnIdle { start.intent(ClientIntent.SetCreateWorkspace(true)) }
        val codex = CreateProviderSelection.choiceOf(ObservedState.codex, ObservedState.scopeE)
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateProvider(codex)) }
        assertEquals(codex, start.form().provider)
        assertTrue(start.form().createWorkspace)
        assertFalse(start.form().createWorkspaceBlocked)

        // A Pi-capable owner still defaults to Pi, unchecked, on a fresh form.
        compose.runOnIdle { start.intent(ClientIntent.DismissDialog(ClientDialogKind.CREATE_SESSION)) }
        compose.runOnIdle { start.intent(ClientIntent.RequestSessionCreate) }
        compose.runOnIdle { start.intent(ClientIntent.SelectCreateOwner(ObservedState.hostA)) }
        assertEquals(CreateProviderChoice.Pi, start.form().provider)
        assertFalse(start.form().createWorkspace)
    }
}
