package io.github.rfairburn.pireviewgate.core.protocol.roster

/**
 * Service identity, version pair, capability identifiers, and the fixed
 * non-configurable ceilings of the roster metadata lane.
 *
 * This lane has its own service name and major/minor pair, deliberately
 * separate from the local child protocol. A different service name, a different
 * major version, or a missing required baseline capability is refused outright;
 * a minor version grants no capability and enables no behavior on its own.
 */
object RosterWire {
    /** Service identity of the metadata channel. */
    const val SERVICE: String = "pi-peer-roster-v1"

    /** Incompatible-change version. A mismatch is refused, never adapted. */
    const val MAJOR: Long = 1

    /** Additive-change version. Grants no capability and enables no behavior. */
    const val MINOR: Long = 0

    /** Compatibility flags used when a full hello has no room for a named capability. */
    const val RECOVER_MINOR: Long = 1
    const val CALLBACK_PAUSE_MINOR: Long = 2
    const val HOST_OBSERVATION_MINOR: Long = 4
    const val LEGACY_HELLO_CAPABILITIES: Int = 16

    /** Every viewer must offer this; a hello without it is refused. */
    const val REQUIRED_CAPABILITY: String = "roster-v1"

    /** Optional capability for the owner Close exchange: protocol support only, never authority. */
    const val CLOSE_CAPABILITY: String = "roster-close-v1"

    /** Optional capability for the rowless owner-create exchange: protocol support only, never authority. */
    const val CREATE_CAPABILITY: String = "roster-create-v1"

    /** Optional capability for the Saved catalog exchange: protocol support only, never delete permission. */
    const val SAVED_CAPABILITY: String = "roster-saved-v1"

    /** Optional capability for the owner rename exchange: protocol support only, never a name store. */
    const val RENAME_CAPABILITY: String = "roster-rename-v1"

    /**
     * Optional capability for the owner's durable roster-slot presentation
     * metadata. It says only that rows on this channel may carry the optional
     * bounded `rosterSlotId` field, and that a row without a slot honestly omits
     * it. It grants nothing: the owner run plus the row's own id stay the only
     * selection, input, and action identity.
     */
    const val ROSTER_SLOT_CAPABILITY: String = "roster-slot-v1"

    /**
     * Optional capability for the owner's native lane: the advertised native
     * launch-target catalog on `snapshot_end`, the typed backend identity on rows
     * the owner reports, and the rowless native create exchange. It states only
     * that the owner really holds both a native create provider and an explicit
     * catalog; protocol support only, never authority or an available target.
     */
    const val NATIVE_CAPABILITY: String = "roster-native-v1"

    /**
     * Optional capability for the owner's SEPARATE exact Codex rename lane. It is
     * negotiated independently from native create and from Pi rename, but an
     * acknowledgement carrying it without [NATIVE_CAPABILITY] is a protocol
     * violation: the owner must also hold the native row/catalog lane and the
     * exact-thread Codex rename handler. The retired host-caption protocol is not
     * offered or acknowledged.
     */
    const val NATIVE_NAME_CAPABILITY: String = "roster-codex-rename-v1"

    /**
     * Optional capability DESCRIBING how the owner's [NATIVE_CAPABILITY] catalog is
     * produced (#493). It depends on that lane: an acknowledgement carrying it without
     * [NATIVE_CAPABILITY] is a protocol violation.
     *
     * Acknowledged, each `snapshot_end` catalog is the owner's fresh read-only launch
     * probe at publication, so its targets are the ones observed launchable then.
     * Unacknowledged (absent or a legacy owner), the catalog is configuration-only and
     * its availability is UNKNOWN: never assumed launchable and never assumed
     * unavailable. It adds no frame, field, target, or kind state, and it grants
     * nothing: the owner still re-reads and re-proves its own live catalog before
     * every native create.
     */
    const val NATIVE_AVAILABILITY_CAPABILITY: String = "roster-native-availability-v1"

    /**
     * Optional capability for the request-specific "create missing workspace
     * directory" flag (#493). Acknowledged, a `create_request` or
     * `create_native_request` may carry the optional boolean `createWorkspace`; the
     * owner honours it on every create lane it supports by a plain recursive mkdir
     * of the requested workspace before launch. It depends on a create lane: an
     * acknowledgement carrying it without [CREATE_CAPABILITY] or [NATIVE_CAPABILITY]
     * is a protocol violation.
     *
     * It is protocol support only, never a permission or grant. An unchecked request
     * omits the field, so it is byte-identical to a legacy frame and works on any
     * owner; a checked request is refused locally, before any write or attempt
     * number, unless the current owner acknowledged this capability. This side never
     * creates a directory itself.
     */
    const val CREATE_WORKSPACE_CAPABILITY: String = "roster-create-workspace-v1"

    /**
     * Optional capability for the owner's specific missing-destination result
     * (#919). Acknowledged, a `create_result` or `create_native_result` may carry
     * the fixed, path-free fact `{"kind":"workspace-missing"}` when the owner
     * positively established that the requested destination workspace directory
     * is absent and created nothing; unacknowledged, that owner still answers
     * with the existing generic `{"kind":"refused"}` and this side never presents
     * the specific fact. It depends on a create lane it can describe (Pi create
     * or native create): an acknowledgement carrying it without one is a protocol
     * violation. It is INDEPENDENT of [CREATE_WORKSPACE_CAPABILITY]: the specific
     * refusal describes a create the viewer did not ask the owner to mkdir, and
     * neither capability implies the other. Protocol description only, never a
     * grant: it adds no frame, no request field, and no new authority.
     */
    const val CREATE_WORKSPACE_RESULT_CAPABILITY: String = "roster-create-workspace-result-v1"

    /**
     * Optional capability for the request-specific Git clone choice (#857), one
     * negotiation covering both directions. Acknowledged, a `create_request` or
     * `create_native_request` may carry `createWorkspace` as exactly
     * `{"clone":{"url":…,"branch":…}}` (branch optional), and the answer to THAT
     * request — and only that request — may carry the fixed outcome
     * `{"kind":"clone-failed","reason":…}` with one of the [CloneFailureReason]
     * words. It depends on the existing [CREATE_WORKSPACE_CAPABILITY] and on a create
     * lane: an acknowledgement carrying it without both is a protocol violation.
     *
     * Protocol support only, never a grant. Unacknowledged, a clone request is
     * refused locally before any write or attempt number and is never downgraded to
     * a plain or mkdir create; a `clone-failed` answer on any channel or request that
     * did not negotiate and ask for a clone fails the channel closed.
     */
    const val CLONE_WORKSPACE_CAPABILITY: String = "roster-clone-workspace-v1"

    /**
     * Optional capability for the owner's per-row callback-health field (#822).
     * Acknowledged, a row may carry the optional `callbackDelivery` object while
     * that row's managed-subtask callback channel is degraded or paused; a row without
     * it is the normal row. It has no dependency, adds no frame, and grants nothing:
     * display metadata only. Unacknowledged, a row carrying the field is a
     * protocol violation, never a fact to silently drop.
     */
    const val CALLBACK_HEALTH_CAPABILITY: String = "roster-callback-health-v1"

    /**
     * Optional capability for the `paused` state of that field (#1060): the user's own
     * interrupt, not an outage. It exists only beside [CALLBACK_HEALTH_CAPABILITY] and
     * is display metadata only. Unacknowledged, an owner sends a pause as `degraded`,
     * and a row carrying `paused` is a protocol violation.
     */
    const val CALLBACK_PAUSE_CAPABILITY: String = "roster-callback-pause-v1"

    /**
     * Optional capability for the owner's per-row Resume/Retry (#922). Acknowledged,
     * a row may carry the optional `recovery` word and the viewer may ask the owner to
     * reopen exactly that row with `recover_request`, answered by one fixed
     * `recover_result`. It has no dependency and is protocol support only, never
     * authority: the owner decides what it offers and re-checks every request.
     * Unacknowledged, a row carrying the field is a protocol violation, never a fact
     * to silently drop.
     */
    const val RECOVER_CAPABILITY: String = "roster-recover-v1"

    /**
     * Optional owner-reported host observation carried with a complete snapshot.
     * It is independent of the native lane and descriptive only.
     */
    const val HOST_OBSERVATION_CAPABILITY: String = "roster-host-observation-v1"

    /**
     * Optional capabilities this implementation knows. An identifier offered by a
     * peer is recorded only when it appears here and is otherwise ignored; an
     * acknowledgement additionally narrows to what the owner can really honour.
     */
    val KNOWN_OPTIONAL_CAPABILITIES: List<String> = listOf(
        CLOSE_CAPABILITY,
        CREATE_CAPABILITY,
        SAVED_CAPABILITY,
        RENAME_CAPABILITY,
        ROSTER_SLOT_CAPABILITY,
        NATIVE_CAPABILITY,
        NATIVE_NAME_CAPABILITY,
        NATIVE_AVAILABILITY_CAPABILITY,
        CREATE_WORKSPACE_CAPABILITY,
        CREATE_WORKSPACE_RESULT_CAPABILITY,
        CLONE_WORKSPACE_CAPABILITY,
        CALLBACK_HEALTH_CAPABILITY,
        CALLBACK_PAUSE_CAPABILITY,
        RECOVER_CAPABILITY,
    )

    /** The observation identifier is negotiated separately from the legacy list. */
    fun isKnownOptionalCapability(capability: String): Boolean =
        capability in KNOWN_OPTIONAL_CAPABILITIES || capability == HOST_OBSERVATION_CAPABILITY

    /**
     * True when [capabilities] respect every optional-capability dependency: the
     * native availability description exists only beside the native lane it
     * describes, the create-workspace flag exists only beside at least one
     * create lane (Pi create or native) it can ride on, and the missing-workspace
     * result exists only beside at least one create lane (Pi create or native)
     * whose result it can describe, and the clone choice exists only beside the
     * create-workspace flag it nests in and a create lane it rides on, and the
     * callback pause exists only beside the callback-health field it is a state of,
     * and Codex rename exists only beside the native lane it depends on.
     */
    fun dependenciesHold(capabilities: Collection<String>): Boolean =
        nativeNameDependencyHolds(capabilities) &&
            nativeAvailabilityDependencyHolds(capabilities) &&
            createWorkspaceDependencyHolds(capabilities) &&
            createWorkspaceResultDependencyHolds(capabilities) &&
            cloneWorkspaceDependencyHolds(capabilities) &&
            callbackPauseDependencyHolds(capabilities)

    /** The callback pause is present only beside the callback-health field. */
    fun callbackPauseDependencyHolds(capabilities: Collection<String>): Boolean =
        !capabilities.contains(CALLBACK_PAUSE_CAPABILITY) || capabilities.contains(CALLBACK_HEALTH_CAPABILITY)

    /** Exact Codex rename is present only beside the native row/catalog lane. */
    fun nativeNameDependencyHolds(capabilities: Collection<String>): Boolean =
        !capabilities.contains(NATIVE_NAME_CAPABILITY) || capabilities.contains(NATIVE_CAPABILITY)

    /** The native availability description is present only beside the native lane. */
    fun nativeAvailabilityDependencyHolds(capabilities: Collection<String>): Boolean =
        !capabilities.contains(NATIVE_AVAILABILITY_CAPABILITY) || capabilities.contains(NATIVE_CAPABILITY)

    /** The create-workspace flag is present only beside a Pi create or native create lane. */
    fun createWorkspaceDependencyHolds(capabilities: Collection<String>): Boolean =
        !capabilities.contains(CREATE_WORKSPACE_CAPABILITY) ||
            capabilities.contains(CREATE_CAPABILITY) ||
            capabilities.contains(NATIVE_CAPABILITY)

    /** The missing-workspace result is present only beside a Pi create or native create lane. */
    fun createWorkspaceResultDependencyHolds(capabilities: Collection<String>): Boolean =
        !capabilities.contains(CREATE_WORKSPACE_RESULT_CAPABILITY) ||
            capabilities.contains(CREATE_CAPABILITY) ||
            capabilities.contains(NATIVE_CAPABILITY)

    /**
     * The clone choice is present only beside the create-workspace flag it nests in
     * and a Pi create or native create lane.
     */
    fun cloneWorkspaceDependencyHolds(capabilities: Collection<String>): Boolean =
        !capabilities.contains(CLONE_WORKSPACE_CAPABILITY) ||
            capabilities.contains(CREATE_WORKSPACE_CAPABILITY) &&
            (capabilities.contains(CREATE_CAPABILITY) || capabilities.contains(NATIVE_CAPABILITY))

    /** One metadata subscription per channel; not configurable. */
    const val MAX_SUBSCRIPTIONS_PER_CHANNEL: Int = 1

    /** One snapshot transfer in flight per channel; not configurable. */
    const val MAX_IN_FLIGHT_TRANSFERS: Int = 1

    /** One newest-wins pending snapshot per channel; not configurable. */
    const val MAX_PENDING_SNAPSHOTS: Int = 1
}

/** Largest value a JSON number can carry exactly, mirroring the source's safe-integer limit. */
const val MAX_SAFE_INTEGER: Long = 9_007_199_254_740_991L
