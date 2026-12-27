package io.github.rfairburn.pireviewgate.ui.client

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import io.github.rfairburn.pireviewgate.R
import io.github.rfairburn.pireviewgate.core.client.ui.ClientIntent
import io.github.rfairburn.pireviewgate.core.client.ui.ClientRoute
import io.github.rfairburn.pireviewgate.core.client.ui.ClientUiState
import io.github.rfairburn.pireviewgate.core.client.ui.RosterFreshness
import io.github.rfairburn.pireviewgate.core.protocol.roster.HostVolume
import java.util.Locale

/** Read-only host facts from the latest complete roster observation. */
@Composable
fun HostResourcesScreen(
    state: ClientUiState,
    onIntent: (ClientIntent) -> Unit,
    modifier: Modifier = Modifier,
) {
    val hostId = (state.route as? ClientRoute.HostResources)?.hostId ?: return
    val host = state.associationState(hostId)
    val roster = host?.roster
    val observation = roster?.hostObservation?.takeIf { roster.freshness == RosterFreshness.CURRENT }
    val resources = observation?.resources
    val volumes = resources?.volumes
    val unavailable = stringResource(R.string.host_resources_unavailable)

    LazyColumn(
        modifier = modifier.fillMaxSize(),
        contentPadding = PaddingValues(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            ClientCard {
                Text(
                    text = host?.host?.label?.value ?: unavailable,
                    style = MaterialTheme.typography.titleMedium,
                )
                FactRow(stringResource(R.string.host_resources_os), observation?.platform ?: unavailable)
                FactRow(stringResource(R.string.host_resources_arch), observation?.arch ?: unavailable)
                FactRow(
                    stringResource(R.string.host_resources_cpu),
                    resources?.cpuUsagePercent?.let(::formatHostCpu) ?: unavailable,
                )
                FactRow(
                    stringResource(R.string.host_resources_free_ram),
                    resources?.freeMemoryBytes?.let(::formatHostBytes) ?: unavailable,
                )
            }
        }
        item {
            Button(
                onClick = { onIntent(ClientIntent.RefreshHostResources(hostId)) },
                modifier = Modifier.fillMaxWidth(),
            ) { Text(stringResource(R.string.action_refresh)) }
            OutlinedButton(
                onClick = { onIntent(ClientIntent.DismissHostResources(hostId)) },
                modifier = Modifier.fillMaxWidth(),
            ) { Text(stringResource(R.string.action_back)) }
        }
        item { Text(stringResource(R.string.host_resources_volumes), style = MaterialTheme.typography.titleMedium) }
        if (volumes == null) {
            item { Text(unavailable, style = MaterialTheme.typography.bodyMedium) }
        } else if (volumes.isEmpty()) {
            item { Text(stringResource(R.string.host_resources_no_volumes), style = MaterialTheme.typography.bodyMedium) }
        } else {
            items(volumes) { volume ->
                HostVolumeRow(volume)
            }
        }
    }
}

@Composable
private fun HostVolumeRow(volume: HostVolume) {
    ClientCard {
        Text(volume.mount, style = MaterialTheme.typography.bodyMedium)
        FactRow(stringResource(R.string.host_resources_free_space), formatHostBytes(volume.freeBytes))
    }
}

/** Binary units keep large host values readable without discarding small values. */
internal fun formatHostBytes(bytes: Long): String {
    val units = arrayOf("B", "KiB", "MiB", "GiB", "TiB", "PiB")
    if (bytes < 1024L) return "$bytes B"
    var value = bytes.toDouble()
    var unit = 0
    while (value >= 1024.0 && unit < units.lastIndex) {
        value /= 1024.0
        unit += 1
    }
    return String.format(Locale.US, "%.1f %s", value, units[unit])
}

internal fun formatHostCpu(percent: Double): String = String.format(Locale.US, "%.1f%%", percent)
