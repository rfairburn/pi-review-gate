package io.github.rfairburn.pireviewgate.core.protocol.roster

import io.github.rfairburn.pireviewgate.core.protocol.roster.internal.RosterJson
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.math.floor

/** One reported volume mount and its available space. */
public data class HostVolume(
    public val mount: String,
    public val freeBytes: Long,
)

/** Optional resource facts reported by a host. Absence is never a zero reading. */
public data class HostResourceObservation(
    public val freeMemoryBytes: Long? = null,
    public val cpuUsagePercent: Double? = null,
    public val volumes: List<HostVolume>? = null,
)

/**
 * The host's own description, carried only as part of a complete roster snapshot.
 * Platform and architecture are descriptive facts, never routing or permission
 * evidence.
 */
public data class HostObservation(
    public val platform: String? = null,
    public val arch: String? = null,
    public val resources: HostResourceObservation? = null,
)

/**
 * Closed codec for the negotiated host-observation JSON value.
 *
 * The parser intentionally mirrors the source contract: unknown keys and present
 * values of the wrong shape invalidate the whole observation. Nullable Kotlin
 * fields preserve the distinction between an omitted fact and a reported zero.
 */
internal object HostObservationCodec {
    private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

    private val platforms = setOf(
        "aix", "android", "cygwin", "darwin", "freebsd", "haiku", "linux", "netbsd",
        "openbsd", "sunos", "win32",
    )
    private val architectures = setOf(
        "arm", "arm64", "ia32", "loong64", "mips", "mipsel", "ppc", "ppc64", "riscv64",
        "s390", "s390x", "x64",
    )

    fun parse(element: JsonElement?): HostObservation? {
        val record = element as? JsonObject ?: return null
        if (record.keys.any { it !in setOf("platform", "arch", "resources") }) return null

        val platform = record["platform"]?.let { string(it) } ?: if (record.containsKey("platform")) return null else null
        if (record.containsKey("platform") && platform !in platforms) return null
        val arch = record["arch"]?.let { string(it) } ?: if (record.containsKey("arch")) return null else null
        if (record.containsKey("arch") && arch !in architectures) return null

        val resources = if (record.containsKey("resources")) {
            readResources(record["resources"]) ?: return null
        } else {
            null
        }
        return HostObservation(platform = platform, arch = arch, resources = resources)
    }

    fun parseText(text: String): HostObservation? = parse(RosterJson.parse(text))

    /** Canonical JSON, or null when this model cannot be represented by the contract. */
    fun encode(observation: HostObservation): String? {
        val fields = mutableListOf<Pair<String, String>>()
        observation.platform?.let {
            if (it !in platforms) return null
            fields += "platform" to RosterJson.stringOf(it)
        }
        observation.arch?.let {
            if (it !in architectures) return null
            fields += "arch" to RosterJson.stringOf(it)
        }
        observation.resources?.let { resources ->
            val resourceFields = mutableListOf<Pair<String, String>>()
            resources.freeMemoryBytes?.let {
                if (!safeBytes(it)) return null
                resourceFields += "freeMemoryBytes" to it.toString()
            }
            resources.cpuUsagePercent?.let {
                if (!it.isFinite() || it < 0.0 || it > 100.0) return null
                resourceFields += "cpuUsagePercent" to RosterJson.numberString(it)
            }
            resources.volumes?.let { volumes ->
                val encodedVolumes = volumes.map { volume ->
                    if (volume.mount.isEmpty() || !safeBytes(volume.freeBytes)) return null
                    obj(listOf(
                        "mount" to RosterJson.stringOf(volume.mount),
                        "freeBytes" to volume.freeBytes.toString(),
                    ))
                }
                resourceFields += "volumes" to encodedVolumes.joinToString(",", "[", "]")
            }
            fields += "resources" to obj(resourceFields)
        }
        return obj(fields)
    }

    private fun readResources(element: JsonElement?): HostResourceObservation? {
        val record = element as? JsonObject ?: return null
        if (record.keys.any { it !in setOf("freeMemoryBytes", "cpuUsagePercent", "volumes") }) return null

        val freeMemory = if (record.containsKey("freeMemoryBytes")) {
            readSafeInteger(record["freeMemoryBytes"]) ?: return null
        } else {
            null
        }
        val cpu = if (record.containsKey("cpuUsagePercent")) {
            readCpu(record["cpuUsagePercent"]) ?: return null
        } else {
            null
        }
        val volumes = if (record.containsKey("volumes")) {
            val array = record["volumes"] as? JsonArray ?: return null
            val copied = mutableListOf<HostVolume>()
            for (elementVolume in array) {
                val volume = elementVolume as? JsonObject ?: return null
                if (volume.keys != setOf("mount", "freeBytes")) return null
                val mount = string(volume["mount"]) ?: return null
                if (mount.isEmpty()) return null
                val freeBytes = readSafeInteger(volume["freeBytes"]) ?: return null
                copied += HostVolume(mount, freeBytes)
            }
            copied.toList()
        } else {
            null
        }
        return HostResourceObservation(freeMemory, cpu, volumes)
    }

    private fun string(element: JsonElement?): String? =
        (element as? JsonPrimitive)?.takeIf { it.isString }?.content

    private fun readSafeInteger(element: JsonElement?): Long? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive.isString) return null
        val value = primitive.content.toDoubleOrNull() ?: return null
        if (!value.isFinite() || value < 0.0 || value > MAX_SAFE_INTEGER.toDouble() || value != floor(value)) {
            return null
        }
        return value.toLong()
    }

    private fun readCpu(element: JsonElement?): Double? {
        val primitive = element as? JsonPrimitive ?: return null
        if (primitive.isString) return null
        val value = primitive.content.toDoubleOrNull() ?: return null
        return value.takeIf { it.isFinite() && it >= 0.0 && it <= 100.0 }
    }

    private fun safeBytes(value: Long): Boolean = value >= 0L && value <= MAX_SAFE_INTEGER

    private fun obj(fields: List<Pair<String, String>>): String =
        fields.joinToString(",", "{", "}") { (key, value) -> "${RosterJson.stringOf(key)}:$value" }
}
