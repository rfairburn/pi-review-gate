package io.github.rfairburn.pireviewgate.core.client.ui

import io.github.rfairburn.pireviewgate.core.hosts.ConfiguredHost
import io.github.rfairburn.pireviewgate.core.hosts.Endpoint
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.hosts.HostLabel
import io.github.rfairburn.pireviewgate.core.client.roster.NativeCatalogScope
import io.github.rfairburn.pireviewgate.core.permissions.LocalNetworkRequestToken
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import io.github.rfairburn.pireviewgate.core.protocol.roster.HostObservation
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire

/**
 * What this client currently observes about one host's connection lifecycle.
 *
 * The set is the operator-visible lifecycle, not a transport state machine: the
 * future controller maps its own attempts onto these values. [DISCONNECTED] covers
 * both "never connected" and "an explicit Disconnect was honoured"; the saved
 * [ConfiguredHost.reconnectSuppressed] fact says which.
 */
public enum class HostConnectionState {
    DISCONNECTED,
    CONNECTING,
    PAIRING,
    RETRYING,
    CONNECTED,
    ERROR,
}

/**
 * How current one host's roster view is.
 *
 * Only a host that actually reported a snapshot can be [CURRENT] or [STALE]; a host
 * that never reported one has no [HostUiState.roster] at all, which is a different
 * statement from a snapshot carrying zero rows.
 */
public enum class RosterFreshness {
    /** The last complete snapshot is the one this client is still being fed. */
    CURRENT,

    /** The connection closed or the view aged out: rows are retained but no longer live. */
    STALE,
}

/** Three-valued view of one optional negotiated capability. */
public enum class CapabilityStatus {
    /** Nothing is known yet: no acknowledgement was observed on this connection. */
    UNKNOWN,

    /** This connection's acknowledgement included the capability. */
    SUPPORTED,

    /** This connection's acknowledgement completed and did not include the capability. */
    UNSUPPORTED,
}

/**
 * The owner-negotiated capabilities of one live connection.
 *
 * [negotiated] is true only after this connection's acknowledgement was observed.
 * Until then every per-capability status is [CapabilityStatus.UNKNOWN] and no
 * capability-gated affordance may be offered: an unknown capability is never
 * rendered as support, and never rendered as refusal either.
 *
 * This is a projection of the roster lane's own capability identifiers
 * ([RosterWire]); it adds no capability of its own and grants nothing.
 */
public data class HostCapabilities(
    public val negotiated: Boolean = false,
    public val minor: Long? = null,
    public val close: CapabilityStatus = CapabilityStatus.UNKNOWN,
    public val create: CapabilityStatus = CapabilityStatus.UNKNOWN,
    public val saved: CapabilityStatus = CapabilityStatus.UNKNOWN,
    public val rename: CapabilityStatus = CapabilityStatus.UNKNOWN,
    public val rosterSlot: CapabilityStatus = CapabilityStatus.UNKNOWN,
    public val native: CapabilityStatus = CapabilityStatus.UNKNOWN,
    public val nativeName: CapabilityStatus = CapabilityStatus.UNKNOWN,
    /**
     * Whether the owner described its native catalog as a fresh launch probe. Without
     * it (or without the native lane beside it) native availability is unknown and is
     * claimed neither way; see [HostUiState.canCreateNativeSession].
     */
    public val nativeAvailability: CapabilityStatus = CapabilityStatus.UNKNOWN,
    /**
     * Whether the owner honours the request-specific create-workspace flag on its
     * create lanes. Protocol support only; see [HostUiState.canCreateWorkspace].
     */
    public val createWorkspace: CapabilityStatus = CapabilityStatus.UNKNOWN,
    /**
     * Whether the owner honours the request-specific Git clone choice (#857) beside
     * the create-workspace flag and a create lane. Protocol support only; see
     * [HostUiState.canCloneWorkspace].
     */
    public val cloneWorkspace: CapabilityStatus = CapabilityStatus.UNKNOWN,
    /** Whether the owner may offer Resume/Retry on a row (#922). Protocol support only. */
    public val recover: CapabilityStatus = CapabilityStatus.UNKNOWN,
    /** Whether the owner acknowledged fresh host resource observations. */
    public val hostObservation: CapabilityStatus = CapabilityStatus.UNKNOWN,
) {
    /** Support for one identifier, or [CapabilityStatus.UNKNOWN] before negotiation. */
    public fun statusOf(capability: String): CapabilityStatus = when (capability) {
        RosterWire.CLOSE_CAPABILITY -> close
        RosterWire.CREATE_CAPABILITY -> create
        RosterWire.SAVED_CAPABILITY -> saved
        RosterWire.RENAME_CAPABILITY -> rename
        RosterWire.ROSTER_SLOT_CAPABILITY -> rosterSlot
        RosterWire.NATIVE_CAPABILITY -> native
        RosterWire.NATIVE_NAME_CAPABILITY -> nativeName
        RosterWire.NATIVE_AVAILABILITY_CAPABILITY -> nativeAvailability
        RosterWire.CREATE_WORKSPACE_CAPABILITY -> createWorkspace
        RosterWire.CLONE_WORKSPACE_CAPABILITY -> cloneWorkspace
        RosterWire.RECOVER_CAPABILITY -> recover
        RosterWire.HOST_OBSERVATION_CAPABILITY -> hostObservation
        else -> CapabilityStatus.UNKNOWN
    }

    /** True only when this connection positively acknowledged [capability]. */
    public fun supports(capability: String): Boolean = statusOf(capability) == CapabilityStatus.SUPPORTED

    public companion object {
        /** Nothing is known yet. Every gated affordance stays closed. */
        public val UNKNOWN: HostCapabilities = HostCapabilities()

        /**
         * Project one completed acknowledgement.
         *
         * Identifiers this implementation does not know are ignored, exactly as the
         * lane ignores them; every known optional capability is then reported as
         * SUPPORTED or UNSUPPORTED because the acknowledgement is complete.
         */
        public fun fromAcknowledged(capabilities: List<String>, minor: Long): HostCapabilities =
            HostCapabilities(
                negotiated = true,
                minor = minor,
                close = status(capabilities, RosterWire.CLOSE_CAPABILITY),
                create = status(capabilities, RosterWire.CREATE_CAPABILITY),
                saved = status(capabilities, RosterWire.SAVED_CAPABILITY),
                rename = status(capabilities, RosterWire.RENAME_CAPABILITY),
                rosterSlot = status(capabilities, RosterWire.ROSTER_SLOT_CAPABILITY),
                native = status(capabilities, RosterWire.NATIVE_CAPABILITY),
                nativeName = if (RosterWire.nativeNameDependencyHolds(capabilities)) {
                    status(capabilities, RosterWire.NATIVE_NAME_CAPABILITY)
                } else {
                    CapabilityStatus.UNSUPPORTED
                },
                nativeAvailability = if (RosterWire.nativeAvailabilityDependencyHolds(capabilities)) {
                    status(capabilities, RosterWire.NATIVE_AVAILABILITY_CAPABILITY)
                } else {
                    CapabilityStatus.UNSUPPORTED
                },
                createWorkspace = if (RosterWire.createWorkspaceDependencyHolds(capabilities)) {
                    status(capabilities, RosterWire.CREATE_WORKSPACE_CAPABILITY)
                } else {
                    CapabilityStatus.UNSUPPORTED
                },
                cloneWorkspace = if (RosterWire.cloneWorkspaceDependencyHolds(capabilities)) {
                    status(capabilities, RosterWire.CLONE_WORKSPACE_CAPABILITY)
                } else {
                    CapabilityStatus.UNSUPPORTED
                },
                recover = status(capabilities, RosterWire.RECOVER_CAPABILITY),
                hostObservation = status(capabilities, RosterWire.HOST_OBSERVATION_CAPABILITY),
            )

        private fun status(capabilities: List<String>, capability: String): CapabilityStatus =
            if (capability in capabilities) CapabilityStatus.SUPPORTED else CapabilityStatus.UNSUPPORTED
    }
}

/**
 * What this client knows about one owner's Saved delete exposure.
 *
 * [UNKNOWN] is the honest starting point and the safe one: delete affordances stay
 * hidden until the owner positively exposes them, and they stay hidden when the
 * owner says it does not expose them.
 */
public enum class SavedPolicyStatus {
    UNKNOWN,
    OFF,
    EXPOSED,
}

/**
 * The identity facts of one host entry as the UI shows it.
 *
 * A saved host carries its [ConfiguredHost] facts unchanged, and [saved] returns
 * that association. A relay-only origin has no saved association and no address:
 * [endpoint] is null, [saved] is null, and no address-based action exists for it.
 */
public data class HostEntryIdentity(
    val id: HostId,
    val label: HostLabel,
    val endpoint: Endpoint?,
    val previouslyConnected: Boolean = false,
    val reconnectSuppressed: Boolean = false,
) {
    /** The saved association, or null for a relay-only origin. */
    public val saved: ConfiguredHost?
        get() = endpoint?.let { ConfiguredHost(id, label, it, previouslyConnected, reconnectSuppressed) }

    public companion object {
        public fun of(host: ConfiguredHost): HostEntryIdentity =
            HostEntryIdentity(host.id, host.label, host.endpoint, host.previouslyConnected, host.reconnectSuppressed)
    }
}

/**
 * How one entry is currently reached through a relay. [viaLabel] names the
 * directly connected coordinator — a secondary hint, never the host's name.
 * [originFingerprint] is display-only proof text of the exact origin identity.
 */
public data class HostRelayUi(
    public val viaLabel: String,
    public val originFingerprint: String,
)

/**
 * One host's complete view state.
 *
 * [host] carries the saved association's facts unchanged — the same values the
 * durable catalog holds, so label, endpoint, connection history, and reconnect
 * suppression are never copied into a second mutable store — or, for a
 * relay-only origin, its stable local id and display name with no endpoint.
 *
 * [relay] is non-null while the entry is served through a relay: always for a
 * relay-only origin, and for a saved host only while its direct route is down.
 *
 * [roster] is `null` while this host has never produced a complete snapshot. That
 * is deliberately distinct from a snapshot whose [RosterSnapshot.rows] is empty,
 * which is the owner positively reporting zero sessions.
 *
 * [serverFingerprint] is display-only proof text for the identity this client
 * remembers for this host at its saved endpoint. `null` means unknown; it is never
 * a placeholder, and it never carries key material or a secret.
 *
 * [noticeText] is bounded, controller-supplied display text for the current
 * connection condition. It is never raw peer text, a path, or an exception message.
 *
 * [pendingConnectToken] is the explicit-connect-intent token the controller issues
 * when the platform's local-network permission applies. The UI echoes it back inside
 * [ClientIntent.ConnectHost] on the operator's own Connect tap and never mints one:
 * the caller owns the generation, and the permission is never requested on
 * composition or resume.
 */
public data class HostUiState(
    public val host: HostEntryIdentity,
    public val connection: HostConnectionState = HostConnectionState.DISCONNECTED,
    public val roster: RosterSnapshot? = null,
    public val capabilities: HostCapabilities = HostCapabilities.UNKNOWN,
    public val savedPolicy: SavedPolicyStatus = SavedPolicyStatus.UNKNOWN,
    /**
     * Native targets committed with the CURRENT snapshot for [roster], or `null`
     * when no current catalog is offered. A stale catalog is never published here,
     * so a previous owner run's provider can never be selected.
     */
    public val nativeCliTargets: List<NativeCliTarget>? = null,
    /**
     * The exact catalog observation lifetime of [nativeCliTargets], or `null` when
     * none is current. It changes on every catalog add/remove/relabel/reorder/
     * withdrawal/re-advertisement and stays unchanged across roster-only revisions.
     */
    public val nativeCatalogScope: NativeCatalogScope? = null,
    public val serverFingerprint: String? = null,
    public val noticeText: String? = null,
    public val pendingConnectToken: LocalNetworkRequestToken? = null,
    public val relay: HostRelayUi? = null,
    /**
     * The saved host's own direct-route state while [connection] reports relayed
     * reachability; null when [connection] already is the direct state.
     */
    public val directConnection: HostConnectionState? = null,
) {
    /** A saved host's view state; every field keeps its usual meaning. */
    public constructor(
        host: ConfiguredHost,
        connection: HostConnectionState = HostConnectionState.DISCONNECTED,
        roster: RosterSnapshot? = null,
        capabilities: HostCapabilities = HostCapabilities.UNKNOWN,
        savedPolicy: SavedPolicyStatus = SavedPolicyStatus.UNKNOWN,
        nativeCliTargets: List<NativeCliTarget>? = null,
        nativeCatalogScope: NativeCatalogScope? = null,
        serverFingerprint: String? = null,
        noticeText: String? = null,
        pendingConnectToken: LocalNetworkRequestToken? = null,
    ) : this(
        HostEntryIdentity.of(host), connection, roster, capabilities, savedPolicy, nativeCliTargets,
        nativeCatalogScope, serverFingerprint, noticeText, pendingConnectToken, null,
    )

    /** True for an advertised origin with no saved association or address. */
    public val relayOnly: Boolean get() = host.endpoint == null

    /**
     * True only while this saved host's direct route is connected. Direct Connect and
     * Disconnect follow this fact, never relayed reachability.
     */
    public val directConnected: Boolean
        get() = !relayOnly && (directConnection ?: connection) == HostConnectionState.CONNECTED

    /**
     * Secondary locator text: the saved endpoint, or the relay hint for an origin
     * with no address. It never invents an address.
     */
    public val locatorText: String
        get() = host.endpoint?.displayText() ?: "via " + (relay?.viaLabel?.takeIf { it.isNotEmpty() } ?: "relay")

    /** Rows this host currently contributes to the unified list; none when unknown. */
    public val rows: List<SessionUiState> get() = roster?.rows ?: emptyList()

    /** True when the owner positively reported a roster, even a zero-row one. */
    public val hasRosterObservation: Boolean get() = roster != null

    /** True when rows exist but are no longer live. Never inferred from absence. */
    public val isStale: Boolean get() = roster?.freshness == RosterFreshness.STALE

    /** Delete exposure for this owner's Saved list: only a positive exposure opens it. */
    public val savedDeleteExposed: Boolean get() = savedPolicy == SavedPolicyStatus.EXPOSED

    /**
     * True only when this owner can take a create now: the connection is live *and*
     * create was positively acknowledged. An unacknowledged or unknown capability is
     * never eligible, and eligibility is never inferred from history.
     */
    public val canCreateSession: Boolean
        get() = connection == HostConnectionState.CONNECTED &&
            capabilities.supports(RosterWire.CREATE_CAPABILITY)

    /**
     * True only when this owner may be asked to create a missing workspace directory
     * now: live connection, the flag positively acknowledged, and at least one create
     * lane it can ride on. It grants nothing and is never inferred from history; the
     * chosen lane's own eligibility still decides whether a create can be sent.
     */
    public val canCreateWorkspace: Boolean
        get() = connection == HostConnectionState.CONNECTED &&
            capabilities.supports(RosterWire.CREATE_WORKSPACE_CAPABILITY) &&
            (capabilities.supports(RosterWire.CREATE_CAPABILITY) || capabilities.supports(RosterWire.NATIVE_CAPABILITY))

    /**
     * True only when this owner may be asked to clone a Git repository into the exact
     * destination now (#857): live connection, the clone choice positively
     * acknowledged beside the create-workspace flag it nests in, and at least one
     * create lane. It grants nothing and is never inferred from history; the chosen
     * lane's own eligibility still decides whether a create can be sent.
     */
    public val canCloneWorkspace: Boolean
        get() = canCreateWorkspace && capabilities.supports(RosterWire.CLONE_WORKSPACE_CAPABILITY)

    /** True only when this owner can serve a Saved listing now, by the same rule. */
    public val canBrowseSaved: Boolean
        get() = connection == HostConnectionState.CONNECTED &&
            capabilities.supports(RosterWire.SAVED_CAPABILITY)

    /**
     * True only when this client may OFFER a native create for this owner now: live
     * connection, the native lane positively acknowledged together with its
     * availability description (#493), and a non-empty CURRENT advertised catalog.
     * With the description, that catalog is the owner's fresh launch probe; without
     * it (a legacy owner) native availability is UNKNOWN, so no unverified native
     * choice is offered — this is never a claim that the targets are unavailable.
     * An empty or absent catalog keeps the form Pi-only; a stale one is never
     * eligible. Availability is an observation, never a grant: the owner still
     * re-proves every native create against its own live catalog.
     */
    public val canCreateNativeSession: Boolean
        get() = connection == HostConnectionState.CONNECTED &&
            capabilities.supports(RosterWire.NATIVE_CAPABILITY) &&
            capabilities.supports(RosterWire.NATIVE_AVAILABILITY_CAPABILITY) &&
            roster?.freshness == RosterFreshness.CURRENT &&
            nativeCatalogScope != null &&
            !nativeCliTargets.isNullOrEmpty()
}

/**
 * One host's roster view: whose run it is, how current it is, and its rows.
 *
 * [revision] and [hostRunId] come from the owner's own snapshot and are what a
 * frozen action target is stamped with, so a confirmation always names the snapshot
 * it was drawn from instead of whatever arrived afterwards.
 */
public data class RosterSnapshot(
    public val freshness: RosterFreshness,
    public val hostRunId: String,
    public val revision: Long,
    public val rows: List<SessionUiState>,
    /** Last complete host observation, accompanied by this snapshot's freshness. */
    public val hostObservation: HostObservation? = null,
) {
    /** Zero is meaningful here: this snapshot exists and carries no rows. */
    public val rowCount: Int get() = rows.size
}
