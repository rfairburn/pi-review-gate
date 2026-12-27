package io.github.rfairburn.pireviewgate.ui.client

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import io.github.rfairburn.pireviewgate.R
import io.github.rfairburn.pireviewgate.core.client.ui.BackAction
import io.github.rfairburn.pireviewgate.core.client.ui.ClientIntent
import io.github.rfairburn.pireviewgate.core.client.ui.ClientRoute
import io.github.rfairburn.pireviewgate.core.client.ui.ClientUiState
import io.github.rfairburn.pireviewgate.core.client.ui.NavigationDestination
import io.github.rfairburn.pireviewgate.core.client.ui.TerminalBackAction
import io.github.rfairburn.pireviewgate.core.client.ui.TerminalKeyRequest
import io.github.rfairburn.pireviewgate.core.client.ui.TerminalUiState
import io.github.rfairburn.pireviewgate.core.client.ui.UiCoverage
import io.github.rfairburn.pireviewgate.core.client.ui.backAction
import io.github.rfairburn.pireviewgate.core.client.ui.destination
import io.github.rfairburn.pireviewgate.core.client.ui.placement.TerminalOverlayPlacement
import io.github.rfairburn.pireviewgate.core.client.ui.placement.TerminalOverlayPlacementWarning

/**
 * The whole client screen.
 *
 * It renders [state] and emits [ClientIntent] values, and nothing else: it opens no
 * connection, reads no storage, selects no owner, and keeps no second copy of a
 * host, a row, or a Saved entry. Expansion, text drafts, and which menu is open are
 * the only things it owns.
 *
 * Three things are required rather than defaulted, because a screen that quietly
 * works without them would be lying:
 *
 * - [terminalContent] is where the real terminal surface goes. There is no built-in
 *   placeholder, so a host that has not wired its surface cannot accidentally show a
 *   fake one.
 * - [onTerminalKey] and [onTerminalPaste] are how the toolbar submits keys and a
 *   paste. They reach the surface's own public submit API; this screen never
 *   synthesizes a hardware event or encodes a packet.
 *
 * [status] is the app's latest notice. Non-terminal routes keep their caller-owned
 * status slot; the fullscreen terminal shows it in an overlay instead, so no status
 * row is measured into the terminal pane. Overlay placement, its completed-load
 * readiness, and its warning are passed through unchanged: this screen never opens,
 * reads, or writes their store.
 *
 * [debugInputMessagingEnabled] is the saved whole-app diagnostic presentation
 * preference, off unless the caller passes the stored value. Off suppresses the
 * diagnostic notice presentations this screen draws — the terminal's overlay notice
 * surface with its readiness and placement-warning text and its dismiss control, and
 * the Keys panel's copy of the raw status — with no reserved height and no touch
 * region anywhere. The non-terminal routes' status slot belongs to the caller that
 * reserves it and is suppressed there by the same flag. None of this changes input,
 * delivery, clipboard, storage, or proof behavior, and it never resets or clears what
 * a producer last reported: this screen still only renders what it is given.
 *
 * Coverage is reported from here as well: a modal dialog or the quick switcher sheet
 * means terminal input is suspended and in-flight proofs retire, and the controller
 * learns that from the same screen that drew the covering control.
 */
@Composable
fun RootUIScreen(
    state: ClientUiState,
    onIntent: (ClientIntent) -> Unit,
    onTerminalKey: (TerminalKeyRequest) -> Unit,
    onTerminalPaste: () -> Unit,
    terminalContent: @Composable (TerminalUiState) -> Unit,
    status: String? = null,
    debugInputMessagingEnabled: Boolean = false,
    overlayPlacement: TerminalOverlayPlacement = TerminalOverlayPlacement.DEFAULT,
    overlayPlacementWarning: TerminalOverlayPlacementWarning? = null,
    overlayPlacementReady: Boolean = true,
    onOverlayPlacementCommitted: (TerminalOverlayPlacement) -> Unit = {},
) {
    // List positions are owned above the route switch: entering the fullscreen
    // terminal leaves this route's composition, and a state owned by the screen
    // itself would be recreated at the top on the way back.
    val sessionsListState = androidx.compose.foundation.lazy.rememberLazyListState()
    val hostsListState = androidx.compose.foundation.lazy.rememberLazyListState()
    val savedListState = androidx.compose.foundation.lazy.rememberLazyListState()

    UiCommitScope {
        // The saved appearance is the only palette decision this screen makes: every
        // route, dialog, sheet, and control below it inherits it. The terminal's own
        // colors come from the host and never read it.
        ClientTheme(appearance = state.settings.appearance) {
            reportCoverage(state, onIntent)
            handleBack(state, onIntent)

            val route = state.route
            if (route is ClientRoute.Terminal) {
                // Fullscreen: no app bar, navigation bar, sidebar, host list, or
                // permanent key rows. Just the terminal pane and in-window overlays.
                TerminalScreen(
                    terminal = route.terminal,
                    terminalContent = terminalContent,
                    onKey = onTerminalKey,
                    onPaste = onTerminalPaste,
                    onIntent = onIntent,
                    status = status,
                    debugInputMessagingEnabled = debugInputMessagingEnabled,
                    overlayPlacement = overlayPlacement,
                    overlayPlacementWarning = overlayPlacementWarning,
                    overlayPlacementReady = overlayPlacementReady,
                    onOverlayPlacementCommitted = onOverlayPlacementCommitted,
                )
            } else {
                NonTerminalScaffold(
                    state = state,
                    onIntent = onIntent,
                    content = { padding ->
                        Box(modifier = Modifier.padding(padding)) {
                            when (route) {
                                is ClientRoute.Sessions -> SessionsScreen(
                                    state = state,
                                    onIntent = onIntent,
                                    listState = sessionsListState,
                                )
                                is ClientRoute.Hosts -> HostsScreen(
                                    state = state,
                                    onIntent = onIntent,
                                    listState = hostsListState,
                                )
                                is ClientRoute.Settings -> SettingsScreen(state = state, onIntent = onIntent)
                                is ClientRoute.Saved -> SavedScreen(
                                    state = state,
                                    onIntent = onIntent,
                                    listState = savedListState,
                                )
                                is ClientRoute.HostResources -> HostResourcesScreen(
                                    state = state,
                                    onIntent = onIntent,
                                    modifier = Modifier.fillMaxSize(),
                                )
                                is ClientRoute.Terminal -> Unit
                            }
                        }
                    },
                )
            }

            if ((route as? ClientRoute.Terminal)?.terminal?.quickSwitcherVisible == true) {
                QuickSwitcherSheet(state = state, onIntent = onIntent)
            }

            ClientDialogLayer(state = state, onIntent = onIntent)
        }
    }
}

/**
 * The scaffold every non-terminal route shares.
 *
 * The header band is [NON_TERMINAL_HEADER_HEIGHT] plus the window's own top inset, and
 * that one value is what decides how far each route's first row sits below the title and
 * actions: the routes keep their own leading content padding (12dp on Sessions, Hosts,
 * and Saved, 16dp on Settings) and never compensate for the header themselves. Material3's
 * 64dp default left an empty strip under the header's controls, so the gap below them read
 * larger than the 12dp slot a list already keeps between its own rows.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun NonTerminalScaffold(
    state: ClientUiState,
    onIntent: (ClientIntent) -> Unit,
    content: @Composable (PaddingValues) -> Unit,
) {
    val route = state.route
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(stringResource(route.titleRes())) },
                expandedHeight = NON_TERMINAL_HEADER_HEIGHT,
                navigationIcon = {
                    val backAction = state.backAction()
                    if (backAction != BackAction.SYSTEM_DEFAULT) {
                        TextButton(onClick = {
                            when (backAction) {
                                BackAction.SHOW_SESSIONS -> onIntent(
                                    ClientIntent.ShowDestination(NavigationDestination.SESSIONS),
                                )
                                BackAction.DISMISS_HOST_RESOURCES -> onIntent(
                                    ClientIntent.DismissHostResources((route as ClientRoute.HostResources).hostId),
                                )
                                BackAction.SYSTEM_DEFAULT -> Unit
                            }
                        }) {
                            Text(stringResource(R.string.action_back))
                        }
                    }
                },
                actions = {
                    if (route != ClientRoute.Settings) {
                        TextButton(onClick = { onIntent(ClientIntent.ShowDestination(NavigationDestination.SETTINGS)) }) {
                            Text(stringResource(R.string.nav_settings))
                        }
                    }
                },
            )
        },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(
                    selected = route.destination() == NavigationDestination.SESSIONS,
                    onClick = { onIntent(ClientIntent.ShowDestination(NavigationDestination.SESSIONS)) },
                    icon = {},
                    label = { Text(stringResource(R.string.nav_sessions)) },
                )
                NavigationBarItem(
                    selected = route.destination() == NavigationDestination.HOSTS,
                    onClick = { onIntent(ClientIntent.ShowDestination(NavigationDestination.HOSTS)) },
                    icon = {},
                    label = { Text(stringResource(R.string.nav_hosts)) },
                )
                NavigationBarItem(
                    selected = route.destination() == NavigationDestination.SETTINGS,
                    onClick = { onIntent(ClientIntent.ShowDestination(NavigationDestination.SETTINGS)) },
                    icon = {},
                    label = { Text(stringResource(R.string.nav_settings)) },
                )
            }
        },
        content = content,
    )
}

/**
 * The shared header's content band, in dp, excluding any window inset.
 *
 * It is the height of the tallest control the header holds — a Material3 text button's own
 * 48dp target — so the title and the Back and Settings actions keep their full touch target
 * inside the band instead of floating in extra space above and below it. Window insets are
 * left at Material3's own defaults and are still consumed by the header.
 */
private val NON_TERMINAL_HEADER_HEIGHT = 48.dp

/**
 * Report coverage upward whenever a modal or a sheet appears or disappears.
 *
 * Menus report their own coverage where they open, so this only escalates to a modal
 * or a sheet and only steps back down from those.
 */
@Composable
private fun reportCoverage(state: ClientUiState, onIntent: (ClientIntent) -> Unit) {
    val modal = state.dialogs.hasModal
    val sheet = (state.route as? ClientRoute.Terminal)?.terminal?.quickSwitcherVisible == true
    LaunchedEffect(modal, sheet) {
        when {
            modal -> onIntent(ClientIntent.UiCoverageChanged(UiCoverage.MODAL_DIALOG))
            sheet -> onIntent(ClientIntent.UiCoverageChanged(UiCoverage.BOTTOM_SHEET))
            state.coverage == UiCoverage.MODAL_DIALOG || state.coverage == UiCoverage.BOTTOM_SHEET ->
                onIntent(ClientIntent.UiCoverageChanged(UiCoverage.NONE))
            else -> Unit
        }
    }
}

/**
 * System back.
 *
 * On the terminal the order is fixed: retire the quick switcher, then let the soft
 * keyboard go, then leave the terminal. (TerminalScreen's own handler closes an open
 * Keys pop-out after the keyboard and before leaving.) Anywhere else, Hosts,
 * Settings, and Saved return to the session list, and on the session list itself the
 * UI claims nothing so the system decides.
 */
@Composable
private fun handleBack(state: ClientUiState, onIntent: (ClientIntent) -> Unit) {
    val route = state.route
    if (route is ClientRoute.Terminal) {
        BackHandler(enabled = true) {
            when (route.terminal.backAction()) {
                TerminalBackAction.DISMISS_QUICK_SWITCHER -> onIntent(ClientIntent.DismissQuickSwitcher)
                TerminalBackAction.DISMISS_KEYBOARD -> onIntent(ClientIntent.SetTerminalKeyboardVisible(false))
                TerminalBackAction.LEAVE_TERMINAL -> onIntent(ClientIntent.LeaveTerminal)
            }
        }
        return
    }
    val backAction = state.backAction()
    BackHandler(enabled = backAction != BackAction.SYSTEM_DEFAULT) {
        when (backAction) {
            BackAction.SHOW_SESSIONS -> onIntent(ClientIntent.ShowDestination(NavigationDestination.SESSIONS))
            BackAction.DISMISS_HOST_RESOURCES -> onIntent(
                ClientIntent.DismissHostResources((route as ClientRoute.HostResources).hostId),
            )
            BackAction.SYSTEM_DEFAULT -> Unit
        }
    }
}

private fun ClientRoute.titleRes(): Int = when (this) {
    is ClientRoute.Sessions -> R.string.sessions_title
    is ClientRoute.Hosts -> R.string.hosts_title
    is ClientRoute.Settings -> R.string.settings_title
    is ClientRoute.Saved -> R.string.saved_title
    is ClientRoute.HostResources -> R.string.host_resources_title
    is ClientRoute.Terminal -> R.string.terminal_title
}
